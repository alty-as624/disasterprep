const crypto = require("crypto");

const NOTION_VERSION = "2022-06-28";
const PLACE_MAP = { "屋企": "27WW", "對面屋": "33WW" };
const PLACES = new Set(["27WW", "33WW"]);
const DATE_TYPES = new Set(["Best before", "Used by"]);

function allowedOrigin() {
  const configured = process.env.ALLOWED_ORIGIN;
  if (!configured) return "";
  return String(configured).replace(/\/$/, "");
}

function writeDelayMs() {
  const n = Number(process.env.NOTION_WRITE_DELAY_MS);
  return Number.isFinite(n) && n >= 0 ? n : 350;
}

function budgetMs() {
  const n = Number(process.env.SYNC_BUDGET_MS);
  return Number.isFinite(n) && n >= 0 ? n : 8000;
}

function pageSize() {
  const n = Number(process.env.NOTION_PAGE_SIZE);
  if (!Number.isFinite(n) || n < 1) return 100;
  return Math.min(100, Math.floor(n));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function timeOf(value) {
  const t = Date.parse(value || "");
  return Number.isFinite(t) ? t : 0;
}

function mapPlace(place) {
  if (place == null) return "";
  const text = String(place);
  return PLACE_MAP[text] || text;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function readBody(req) {
  const body = req.body;
  if (body == null || body === "") return {};
  if (typeof body === "string") return JSON.parse(body);
  if (Buffer.isBuffer(body)) return JSON.parse(body.toString("utf8") || "{}");
  return body;
}

function applyCors(res) {
  const origin = allowedOrigin();
  if (!origin) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-family-code");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Vary", "Origin");
}

function send(res, status, data) {
  res.statusCode = status;
  if (data === undefined) {
    res.end();
    return;
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

function textChunks(value) {
  const text = String(value || "");
  const chunks = [];
  for (let i = 0; i < text.length; i += 2000) {
    chunks.push({ type: "text", text: { content: text.slice(i, i + 2000) } });
  }
  return chunks;
}

function plain(prop) {
  if (!prop) return "";
  const parts = prop.title || prop.rich_text || [];
  return parts.map((part) => part.plain_text || (part.text && part.text.content) || "").join("");
}

function itemToProperties(item) {
  const place = mapPlace(item.place);
  const dateType = DATE_TYPES.has(item.dateType) ? item.dateType : "";
  const expiry = item.expiry ? String(item.expiry).slice(0, 10) : "";
  const name = String(item.name || item.barcode || "（未有品名）").slice(0, 2000);
  const qty = item.qty == null || item.qty === "" || !Number.isFinite(Number(item.qty)) ? null : Number(item.qty);
  return {
    "品名": { title: [{ type: "text", text: { content: name || "（未有品名）" } }] },
    "Barcode": { rich_text: textChunks(item.barcode || "") },
    "數量": { number: qty },
    "位置": PLACES.has(place) ? { select: { name: place } } : { select: null },
    "到期日": expiry ? { date: { start: expiry } } : { date: null },
    "日期類型": dateType ? { select: { name: dateType } } : { select: null },
    "備註": { rich_text: textChunks(item.note || "") },
    "本地編號": { rich_text: textChunks(item.id) },
    "最後修改": { rich_text: textChunks(item.updatedAt || "") },
    "已刪除": { checkbox: Boolean(item.deleted) }
  };
}

function pageToItem(page) {
  const props = page.properties || {};
  const id = plain(props["本地編號"]).trim();
  if (!id) return null;
  const expiryRaw = props["到期日"] && props["到期日"].date && props["到期日"].date.start || "";
  const qty = props["數量"] ? props["數量"].number : null;
  return {
    id,
    name: plain(props["品名"]),
    barcode: plain(props["Barcode"]),
    qty: qty == null ? null : qty,
    place: mapPlace(props["位置"] && props["位置"].select && props["位置"].select.name || ""),
    dateType: props["日期類型"] && props["日期類型"].select && props["日期類型"].select.name || "",
    expiry: expiryRaw ? String(expiryRaw).slice(0, 10) : "",
    note: plain(props["備註"]),
    updatedAt: plain(props["最後修改"]),
    deleted: Boolean(props["已刪除"] && props["已刪除"].checkbox)
  };
}

function canonicalItem(raw) {
  const place = mapPlace(raw.place || "");
  const qty = raw.qty == null || raw.qty === "" || !Number.isFinite(Number(raw.qty)) ? null : Number(raw.qty);
  return {
    id: String(raw.id),
    name: String(raw.name || ""),
    barcode: String(raw.barcode || ""),
    qty,
    place,
    dateType: DATE_TYPES.has(raw.dateType) ? raw.dateType : String(raw.dateType || ""),
    expiry: raw.expiry ? String(raw.expiry).slice(0, 10) : "",
    note: String(raw.note || ""),
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : "",
    deleted: Boolean(raw.deleted)
  };
}

async function notion(path, options) {
  const response = await fetch("https://api.notion.com/v1" + path, {
    method: options.method,
    headers: {
      "Authorization": "Bearer " + process.env.NOTION_TOKEN,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(options.body || {})
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 200) }; }
  }
  if (response.status === 429 || response.status === 409) {
    const error = new Error(data.message || "notion busy");
    error.status = response.status;
    const retryAfter = Number(response.headers.get("retry-after"));
    error.retryAfter = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : 1;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(data.message || ("Notion " + response.status));
    error.status = response.status;
    throw error;
  }
  return data;
}

async function withRetry(fn) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      if (error.status !== 429 && error.status !== 409) throw error;
      await sleep((error.retryAfter || 1) * 1000);
    }
  }
  throw last;
}

async function queryAll() {
  const databaseId = process.env.NOTION_DATABASE_ID;
  const rows = [];
  let cursor = "";
  do {
    const body = { page_size: pageSize() };
    if (cursor) body.start_cursor = cursor;
    const data = await withRetry(() => notion("/databases/" + encodeURIComponent(databaseId) + "/query", {
      method: "POST",
      body
    }));
    rows.push(...(data.results || []));
    cursor = data.has_more ? data.next_cursor : "";
  } while (cursor);
  return rows;
}

async function mergeAndWrite(localItems) {
  const remoteById = new Map();
  for (const page of await queryAll()) {
    const item = pageToItem(page);
    if (!item) continue;
    const prev = remoteById.get(item.id);
    if (!prev || timeOf(item.updatedAt) > timeOf(prev.item.updatedAt)) {
      remoteById.set(item.id, { pageId: page.id, item });
    }
  }

  const localById = new Map();
  for (const raw of localItems) {
    if (!raw || raw.id == null || String(raw.id).trim() === "") continue;
    const item = canonicalItem(raw);
    const prev = localById.get(item.id);
    if (!prev || timeOf(item.updatedAt) > timeOf(prev.updatedAt)) localById.set(item.id, item);
  }

  const ids = new Set([...remoteById.keys(), ...localById.keys()]);
  const merged = [];
  const writes = [];
  for (const id of ids) {
    const local = localById.get(id);
    const remote = remoteById.get(id);
    if (local && remote) {
      if (timeOf(local.updatedAt) > timeOf(remote.item.updatedAt)) {
        writes.push({ pageId: remote.pageId, item: local });
        merged.push(local);
      } else {
        merged.push(remote.item);
      }
    } else if (local) {
      writes.push({ pageId: null, item: local });
      merged.push(local);
    } else {
      merged.push(remote.item);
    }
  }

  const started = Date.now();
  const budget = budgetMs();
  let incomplete = false;
  for (let index = 0; index < writes.length; index++) {
    if (Date.now() - started >= budget) {
      incomplete = true;
      break;
    }
    const job = writes[index];
    await withRetry(() => {
      if (job.pageId) {
        return notion("/pages/" + encodeURIComponent(job.pageId), {
          method: "PATCH",
          body: { properties: itemToProperties(job.item) }
        });
      }
      return notion("/pages", {
        method: "POST",
        body: {
          parent: { database_id: process.env.NOTION_DATABASE_ID },
          properties: itemToProperties(job.item)
        }
      });
    });
    const pause = writeDelayMs();
    if (pause > 0 && index < writes.length - 1) await sleep(pause);
  }
  return { items: merged, incomplete };
}

async function handler(req, res) {
  applyCors(res);
  if (req.method === "OPTIONS") {
    send(res, 204);
    return;
  }
  if (req.method !== "POST") {
    send(res, 405, { error: "method not allowed" });
    return;
  }
  const code = req.headers["x-family-code"] || "";
  if (!process.env.FAMILY_CODE || !safeEqual(code, process.env.FAMILY_CODE)) {
    send(res, 401, { error: "unauthorized" });
    return;
  }
  if (!process.env.NOTION_TOKEN || !process.env.NOTION_DATABASE_ID) {
    send(res, 500, { error: "sync server is not configured" });
    return;
  }
  let body;
  try {
    body = readBody(req);
  } catch {
    send(res, 400, { error: "invalid json" });
    return;
  }
  const items = Array.isArray(body) ? body : body && body.items;
  if (!Array.isArray(items)) {
    send(res, 400, { error: "items must be an array" });
    return;
  }
  if (items.length > 2000) {
    send(res, 400, { error: "too many items" });
    return;
  }
  try {
    send(res, 200, await mergeAndWrite(items));
  } catch (error) {
    send(res, 502, { error: String(error.message || "notion error").slice(0, 180) });
  }
}

module.exports = handler;
