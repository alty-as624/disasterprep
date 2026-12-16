const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

process.env.NOTION_TOKEN = "secret-test";
process.env.NOTION_DATABASE_ID = "43818883b17d81d4bd9cc887218284e6";
process.env.FAMILY_CODE = "family";
process.env.NOTION_WRITE_DELAY_MS = "0";
process.env.SYNC_BUDGET_MS = "60000";
process.env.NOTION_PAGE_SIZE = "1";
delete process.env.ALLOWED_ORIGIN;

const handler = require("../api/sync");

const notionPages = [];
let seq = 1;
let failPatchOnce = false;
const notionCalls = [];

function notionResponse(status, data, headers) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => (headers && headers[name.toLowerCase()]) || null },
    text: async () => JSON.stringify(data)
  };
}

async function notionFetch(url, opts = {}) {
  const u = new URL(url);
  const method = opts.method || "GET";
  const body = opts.body ? JSON.parse(opts.body) : {};
  notionCalls.push(method + " " + u.pathname);
  if (method === "PATCH" && failPatchOnce) {
    failPatchOnce = false;
    return notionResponse(429, { message: "rate limited" }, { "retry-after": "0" });
  }
  if (u.pathname.endsWith("/query") && method === "POST") {
    const size = body.page_size || 100;
    const start = body.start_cursor ? Number(body.start_cursor) : 0;
    const slice = notionPages.slice(start, start + size);
    const next = start + size;
    const hasMore = next < notionPages.length;
    return notionResponse(200, {
      results: slice.map((page) => ({ id: page.id, properties: page.properties })),
      has_more: hasMore,
      next_cursor: hasMore ? String(next) : null
    });
  }
  if (u.pathname === "/v1/pages" && method === "POST") {
    const page = { id: "pg-" + seq++, properties: body.properties };
    notionPages.push(page);
    return notionResponse(200, page);
  }
  if (u.pathname.startsWith("/v1/pages/") && method === "PATCH") {
    const id = decodeURIComponent(u.pathname.slice("/v1/pages/".length));
    const page = notionPages.find((item) => item.id === id);
    if (!page) return notionResponse(404, { message: "not found" });
    page.properties = { ...page.properties, ...body.properties };
    return notionResponse(200, page);
  }
  return notionResponse(500, { message: "unexpected " + method + " " + u.pathname });
}

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    json: null,
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    end(payload) {
      this.body = payload || "";
      this.json = this.body ? JSON.parse(this.body) : null;
    }
  };
}

async function post(items, code = "family") {
  const res = mockRes();
  await handler({
    method: "POST",
    headers: { "x-family-code": code },
    body: { items }
  }, res);
  return res;
}

function plain(prop) {
  const parts = (prop && (prop.title || prop.rich_text)) || [];
  return parts.map((part) => (part.text && part.text.content) || "").join("");
}

function stored() {
  return notionPages.map((page) => ({
    id: plain(page.properties["本地編號"]),
    name: plain(page.properties["品名"]),
    qty: page.properties["數量"].number,
    place: page.properties["位置"].select && page.properties["位置"].select.name,
    deleted: page.properties["已刪除"].checkbox,
    updatedAt: plain(page.properties["最後修改"])
  }));
}

function byId(items) {
  return new Map(items.map((item) => [item.id, item]));
}

function item(fields) {
  return {
    barcode: "",
    name: "物品",
    qty: 1,
    place: "27WW",
    dateType: "Best before",
    expiry: "2027-01-01",
    note: "",
    deleted: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...fields
  };
}

async function testServer() {
  notionPages.length = 0;
  seq = 1;
  notionCalls.length = 0;
  global.fetch = notionFetch;

  const options = mockRes();
  await handler({ method: "OPTIONS", headers: {} }, options);
  assert.strictEqual(options.statusCode, 204);
  assert.strictEqual(options.headers["access-control-allow-origin"], undefined);

  process.env.ALLOWED_ORIGIN = "https://example.com/";
  const opted = mockRes();
  await handler({ method: "OPTIONS", headers: {} }, opted);
  assert.strictEqual(opted.statusCode, 204);
  assert.strictEqual(opted.headers["access-control-allow-origin"], "https://example.com");
  assert.match(opted.headers["access-control-allow-headers"], /x-family-code/);
  delete process.env.ALLOWED_ORIGIN;

  let fetches = 0;
  global.fetch = async () => { fetches += 1; throw new Error("should not call notion"); };
  const denied = await post([item({ id: "x" })], "wrong");
  assert.strictEqual(denied.statusCode, 401);
  assert.strictEqual(fetches, 0);
  assert.strictEqual(notionPages.length, 0);
  global.fetch = notionFetch;

  const water = item({ id: "water", name: "水", qty: 4, place: "屋企", updatedAt: "2026-04-01T00:00:00.000Z" });
  const rice = item({ id: "rice", name: "米", qty: 2, place: "33WW", updatedAt: "2026-04-01T00:00:00.000Z" });

  const a1 = await post([water]);
  assert.strictEqual(a1.statusCode, 200);
  assert.strictEqual(a1.headers["access-control-allow-origin"], undefined);
  assert.strictEqual(a1.json.incomplete, false);
  assert.strictEqual(byId(a1.json.items).get("water").place, "27WW");
  assert.strictEqual(stored()[0].place, "27WW");
  assert.strictEqual(notionPages.length, 1);

  const b1 = await post([rice]);
  const bMap = byId(b1.json.items);
  assert.strictEqual(bMap.size, 2);
  assert.strictEqual(bMap.get("water").name, "水");
  assert.strictEqual(bMap.get("rice").name, "米");
  assert.strictEqual(notionPages.length, 2);

  const a2 = await post([water]);
  assert.strictEqual(byId(a2.json.items).size, 2);

  const pagesBeforeConflict = notionPages.length;
  const older = item({ id: "rice", name: "米", qty: 2, place: "33WW", updatedAt: "2026-04-02T00:00:00.000Z" });
  const newer = item({ id: "rice", name: "米", qty: 9, place: "33WW", note: "後改", updatedAt: "2026-04-03T00:00:00.000Z" });
  const firstEdit = await post([older]);
  assert.strictEqual(byId(firstEdit.json.items).get("rice").qty, 2);
  const secondEdit = await post([newer]);
  assert.strictEqual(byId(secondEdit.json.items).get("rice").qty, 9);
  const stale = await post([older]);
  assert.strictEqual(byId(stale.json.items).get("rice").qty, 9);
  assert.strictEqual(byId(stale.json.items).get("rice").note, "後改");
  assert.strictEqual(notionPages.length, pagesBeforeConflict);
  assert.strictEqual(stored().find((row) => row.id === "rice").qty, 9);

  notionCalls.length = 0;
  const same = await post([newer]);
  assert.ok(!notionCalls.some((call) => call.startsWith("PATCH") || call.startsWith("POST /v1/pages")));
  assert.ok(notionCalls.some((call) => call.includes("/query")));

  const beforeDelete = notionPages.length;
  const tomb = item({ id: "water", name: "水", qty: 4, place: "27WW", deleted: true, updatedAt: "2026-05-01T00:00:00.000Z" });
  const deleted = await post([tomb]);
  assert.strictEqual(byId(deleted.json.items).get("water").deleted, true);
  assert.strictEqual(notionPages.length, beforeDelete);
  assert.strictEqual(stored().find((row) => row.id === "water").deleted, true);
  const otherPhone = await post([water]);
  assert.strictEqual(byId(otherPhone.json.items).get("water").deleted, true);
  assert.strictEqual(notionPages.length, beforeDelete);

  notionPages.push({
    id: "pg-junk",
    properties: {
      "品名": { title: [{ text: { content: "冇編號" } }] },
      "Barcode": { rich_text: [] },
      "數量": { number: 1 },
      "位置": { select: { name: "27WW" } },
      "到期日": { date: null },
      "日期類型": { select: null },
      "備註": { rich_text: [] },
      "本地編號": { rich_text: [] },
      "最後修改": { rich_text: [] },
      "已刪除": { checkbox: false }
    }
  });
  const withJunk = await post([rice]);
  assert.ok(!byId(withJunk.json.items).has(""));
  assert.strictEqual(notionPages.some((page) => page.id === "pg-junk"), true);

  process.env.SYNC_BUDGET_MS = "0";
  const blocked = await post([item({ id: "new-can", name: "罐頭", updatedAt: "2026-06-01T00:00:00.000Z" })]);
  assert.strictEqual(blocked.json.incomplete, true);
  assert.strictEqual(byId(blocked.json.items).get("new-can").name, "罐頭");
  assert.ok(!stored().some((row) => row.id === "new-can"));
  process.env.SYNC_BUDGET_MS = "60000";
  const resumed = await post([item({ id: "new-can", name: "罐頭", updatedAt: "2026-06-01T00:00:00.000Z" })]);
  assert.strictEqual(resumed.json.incomplete, false);
  assert.strictEqual(stored().find((row) => row.id === "new-can").name, "罐頭");

  failPatchOnce = true;
  const retried = await post([item({ id: "rice", name: "米", qty: 8, place: "33WW", updatedAt: "2026-07-01T00:00:00.000Z" })]);
  assert.strictEqual(retried.statusCode, 200);
  assert.strictEqual(stored().find((row) => row.id === "rice").qty, 8);
}

function classMatches(el, sel) {
  if (!sel.startsWith(".")) return false;
  return el.className.split(/\s+/).includes(sel.slice(1));
}
function findAll(el, sel) {
  const out = [];
  for (const child of el.children || []) {
    if (classMatches(child, sel)) out.push(child);
    out.push(...findAll(child, sel));
  }
  return out;
}
function makeEl(tag) {
  const el = {
    tagName: tag,
    id: "",
    className: "",
    value: "",
    textContent: "",
    style: {},
    dataset: {},
    children: [],
    files: null,
    type: "",
    href: "",
    download: "",
    hidden: false,
    onclick: null,
    onchange: null,
    width: 0,
    height: 0,
    click() { if (typeof this.onclick === "function") return this.onclick(); },
    append(...nodes) { this.children.push(...nodes); },
    play() { return Promise.resolve(); },
    getContext() { return { drawImage() {}, getImageData() { return {}; } }; },
    querySelector(sel) { return findAll(this, sel)[0] || null; },
    querySelectorAll(sel) { return findAll(this, sel); },
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
  };
  let html = "";
  Object.defineProperty(el, "innerHTML", {
    get() { return html; },
    set(value) {
      html = String(value);
      el.children = [];
      if (html.includes('class="name"')) {
        const name = makeEl("div");
        name.className = "name";
        const meta1 = makeEl("div");
        meta1.className = "meta";
        const meta2 = makeEl("div");
        meta2.className = "meta";
        const left = makeEl("div");
        left.children = [name, meta1, meta2];
        const right = makeEl("div");
        right.className = "row";
        el.children = [left, right];
      }
    }
  });
  el.classList = {
    toggle(name, on) {
      const parts = el.className.split(/\s+/).filter(Boolean).filter((cls) => cls !== name);
      const has = el.className.split(/\s+/).includes(name);
      const next = on === undefined ? !has : !!on;
      if (next) parts.push(name);
      el.className = parts.join(" ");
    }
  };
  return el;
}

function boot(storageSeed, options = {}) {
  const data = { ...storageSeed };
  let writes = 0;
  const localStorage = {
    getItem(key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem(key, value) { writes += 1; data[key] = String(value); },
    removeItem(key) { delete data[key]; }
  };
  const els = {};
  const made = [];
  const filters = ["all", "soon", "expired"].map((name) => {
    const button = makeEl("button");
    button.dataset.filter = name;
    button.className = "secondary" + (name === "all" ? " on" : "");
    return button;
  });
  const document = {
    getElementById(id) {
      if (!els[id]) els[id] = makeEl("input");
      els[id].id = id;
      return els[id];
    },
    createElement(tag) {
      const el = makeEl(tag);
      made.push(el);
      return el;
    },
    querySelectorAll(sel) {
      if (sel === "[data-filter]") return filters;
      return [];
    }
  };
  const listeners = {};
  const navigator = {
    onLine: options.onLine === true,
    serviceWorker: {
      controller: null,
      register() { return Promise.resolve(); },
      addEventListener() {}
    },
    mediaDevices: null
  };
  const location = { protocol: "http:" };
  const sandbox = {
    document,
    localStorage,
    navigator,
    location,
    window: {
      scrollTo() {},
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); }
    },
    confirm: options.confirm || (() => false),
    fetch: options.fetch || (async () => { throw new Error("unexpected fetch"); }),
    URL,
    Blob: class Blob { constructor(parts) { this.parts = parts; } },
    setTimeout,
    clearTimeout,
    Date,
    JSON,
    Math,
    Number,
    Object,
    String,
    Boolean,
    Array,
    Map,
    console,
    atob,
    encodeURIComponent,
    Uint8Array
  };
  sandbox.globalThis = sandbox;
  const script = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const start = script.indexOf("<script>\nconst STORE");
  const end = script.indexOf("</script>", start);
  vm.runInNewContext(script.slice(start + "<script>\n".length, end), sandbox);
  return {
    localStorage,
    data,
    writes: () => writes,
    els,
    made,
    listeners,
    navigator,
    items() { return JSON.parse(data["emergency-supplies-v1"] || "[]"); }
  };
}

async function waitFor(fn) {
  for (let i = 0; i < 50; i++) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

async function testClient() {
  const old = [
    item({ id: "keep", name: "米", place: "27WW", updatedAt: "2026-01-01T00:00:00.000Z" }),
    item({ id: "home", name: "水", place: "屋企", updatedAt: "2026-01-01T00:00:00.000Z" }),
    item({ id: "away", name: "麵", place: "對面屋", updatedAt: "2026-01-01T00:00:00.000Z" }),
    { name: "罐", qty: 1, place: "27WW", dateType: "Best before", expiry: "", note: "" }
  ];
  const first = boot({ "emergency-supplies-v1": JSON.stringify(old) });
  const migrated = first.items();
  const keep = migrated.find((it) => it.id === "keep");
  const home = migrated.find((it) => it.id === "home");
  const away = migrated.find((it) => it.id === "away");
  const added = migrated.find((it) => it.name === "罐");
  assert.strictEqual(keep.updatedAt, "2026-01-01T00:00:00.000Z");
  assert.strictEqual(keep.place, "27WW");
  assert.strictEqual(home.place, "27WW");
  assert.notStrictEqual(home.updatedAt, "2026-01-01T00:00:00.000Z");
  assert.strictEqual(away.place, "33WW");
  assert.ok(added.id);
  assert.ok(added.updatedAt);
  const snapshot = first.data["emergency-supplies-v1"];
  const second = boot({ "emergency-supplies-v1": snapshot });
  assert.strictEqual(second.writes(), 0);
  assert.strictEqual(second.data["emergency-supplies-v1"], snapshot);

  const live = boot({
    "emergency-supplies-v1": JSON.stringify([item({ id: "can", name: "罐頭", qty: 3, updatedAt: "2026-03-01T00:00:00.000Z" })])
  }, { confirm: () => true });
  const del = live.made.find((el) => el.textContent === "刪");
  del.click();
  assert.ok(!live.els.list.innerHTML.includes("罐頭"));
  assert.strictEqual(live.items()[0].deleted, true);
  assert.ok(live.items()[0].updatedAt > "2026-03-01T00:00:00.000Z");
  const reloaded = boot({ "emergency-supplies-v1": live.data["emergency-supplies-v1"] });
  assert.ok(!reloaded.els.list.innerHTML.includes("罐頭"));
  assert.strictEqual(reloaded.items()[0].deleted, true);

  const base = [
    item({ id: "a", name: "水", qty: 1, updatedAt: "2026-01-01T00:00:00.000Z" }),
    item({ id: "b", name: "米", qty: 5, updatedAt: "2026-08-01T00:00:00.000Z" })
  ];
  const importing = boot({
    "emergency-supplies-v1": JSON.stringify(base),
    "emergency-supplies-names-v1": JSON.stringify({ "111": "本地名" })
  });
  importing.els.importFile.files = [{
    text: async () => JSON.stringify({
      items: [
        item({ id: "a", name: "水", qty: 9, updatedAt: "2026-09-01T00:00:00.000Z" }),
        item({ id: "b", name: "米", qty: 1, updatedAt: "2026-01-01T00:00:00.000Z" }),
        item({ id: "c", name: "餅", qty: 2, updatedAt: "2026-09-01T00:00:00.000Z" })
      ],
      names: { "222": "匯入名" }
    })
  }];
  await importing.els.importFile.onchange();
  const imported = byId(importing.items());
  assert.strictEqual(imported.get("a").qty, 9);
  assert.strictEqual(imported.get("b").qty, 5);
  assert.strictEqual(imported.get("c").name, "餅");
  const names = JSON.parse(importing.data["emergency-supplies-names-v1"]);
  assert.strictEqual(names["111"], "本地名");
  assert.strictEqual(names["222"], "匯入名");
}

async function testInFlight() {
  notionPages.length = 0;
  seq = 1;
  notionCalls.length = 0;
  global.fetch = notionFetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sentBodies = [];
  const syncFetch = async (url, opts = {}) => {
    if (String(url).startsWith("https://api.notion.com/")) return notionFetch(url, opts);
    const sent = JSON.parse(opts.body);
    sentBodies.push(sent);
    if (sentBodies.length === 1) await gate;
    const res = mockRes();
    await handler({
      method: "POST",
      headers: { "x-family-code": opts.headers["x-family-code"] },
      body: sent
    }, res);
    return { ok: res.statusCode === 200, status: res.statusCode, json: async () => JSON.parse(res.body) };
  };
  const phone = boot({
    "emergency-supplies-v1": JSON.stringify([item({ id: "shared", name: "水", qty: 1, place: "27WW", updatedAt: "2026-04-01T00:00:00.000Z" })]),
    "emergency-supplies-sync-url": "/api/sync",
    "emergency-supplies-family-code": "family"
  }, { onLine: false, fetch: syncFetch });
  assert.strictEqual(phone.els.syncStatus.textContent, "離線，稍後同步");
  phone.navigator.onLine = true;
  const pending = phone.els.syncBtn.click();
  await waitFor(() => sentBodies.length === 1);
  assert.strictEqual(sentBodies[0].items[0].qty, 1);
  phone.made.find((el) => el.textContent === "改").click();
  phone.els.qty.value = "6";
  phone.els.saveBtn.click();
  assert.strictEqual(phone.items().find((it) => it.id === "shared").qty, 6);
  release();
  await pending;
  await waitFor(() => phone.els.syncStatus.textContent.startsWith("已同步"));
  assert.strictEqual(phone.items().find((it) => it.id === "shared").qty, 6);
  assert.strictEqual(stored().find((row) => row.id === "shared").qty, 6);
  assert.ok(sentBodies.some((body) => body.items.some((it) => it.id === "shared" && it.qty === 6)));

  const tombstoneAt = "2026-12-01T00:00:00.000Z";
  const tombFetch = async (url, opts = {}) => {
    if (String(url).startsWith("https://api.notion.com/")) return notionFetch(url, opts);
    const local = JSON.parse(opts.body).items;
    const incoming = local.map((it) => it.id === "shared" ? { ...it, deleted: true, updatedAt: tombstoneAt } : it);
    return { ok: true, status: 200, json: async () => ({ items: incoming, incomplete: false }) };
  };
  const other = boot({
    "emergency-supplies-v1": JSON.stringify([item({ id: "shared", name: "水", qty: 6, place: "27WW", updatedAt: "2026-08-01T00:00:00.000Z" })]),
    "emergency-supplies-sync-url": "/api/sync",
    "emergency-supplies-family-code": "family"
  }, { onLine: false, fetch: tombFetch });
  other.navigator.onLine = true;
  other.els.syncBtn.click();
  await waitFor(() => other.items()[0] && other.items()[0].deleted === true && other.els.syncStatus.textContent.startsWith("已同步"));
  assert.ok(!other.els.list.innerHTML.includes("水"));
}

async function main() {
  await testServer();
  await testClient();
  await testInFlight();
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const sw = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  assert.ok(html.includes("<option>27WW</option>"));
  assert.ok(html.includes("<option>33WW</option>"));
  assert.ok(!html.includes("<option>屋企</option>"));
  assert.ok(!html.includes("Notion 備份要有網"));
  assert.ok(html.includes("立即同步"));
  assert.ok(sw.includes('const CACHE = "disasterprep-v2"'));
  assert.ok(sw.includes("skipWaiting"));
  assert.ok(sw.includes("clients.claim"));
  assert.ok(sw.includes('includes("/api/")'));
  assert.ok(html.includes('const DEFAULT_SYNC_URL = "/api/sync"'));
  assert.ok(html.includes("controllerchange"));
  assert.ok(!html.includes("/disasterprep/"));
  assert.ok(!sw.includes("/disasterprep/"));
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.webmanifest"), "utf8"));
  assert.strictEqual(manifest.start_url, "./");
  assert.strictEqual(manifest.scope, "./");
  const fresh = boot({});
  assert.strictEqual(fresh.els.syncUrl.value, "/api/sync");
  fresh.els.familyCode.value = "family";
  fresh.els.saveSyncBtn.click();
  assert.strictEqual(fresh.data["emergency-supplies-sync-url"], "/api/sync");
  assert.strictEqual(fresh.els.syncStatus.textContent, "已儲存同步設定。");
  console.log("server merge ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
