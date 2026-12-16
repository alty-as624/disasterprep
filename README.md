# 防災物資

靜態網頁，冇 framework，亦唔使 build。頁面同家人同步都放喺同一個 Vercel project（假設網址係 https://disasterprep.vercel.app）。同步網址係同一網站嘅 `/api/sync`。Notion 金鑰只放喺 Vercel 環境變數，唔好寫入網頁或者 git。

## 設定

### a. Notion integration

1. 開 https://www.notion.so/profile/integrations
2. 建立一個 internal integration，複製佢嘅 secret。
3. 打開「防災物資」資料庫頁面，右上角 **•••** → **Connections** → 加呢個 integration。

### b. Vercel

1. **Add New Project**，import `alty-as624/disasterprep`。
2. Framework preset 選 **Other**。Build command、Install command 留空。Output 用 repo 根目錄。
3. 環境變數：
   - `NOTION_TOKEN`：integration secret
   - `NOTION_DATABASE_ID`：`43818883b17d81d4bd9cc887218284e6`
   - `FAMILY_CODE`：自己定一個家庭密碼，用英文字母同數字。每部電話填同一個。
   - `ALLOWED_ORIGIN` 唔使填。頁面同 API 同一個網站，唔使 CORS。只有另一個網址要呼叫 API 先至填。
4. Deploy。如果 Vercel 個 project 名唔係 `disasterprep`，用佢畀你嘅網址。

`vercel.json` 會喺 `/` 出 `index.html`，`sw.js` 用 `Cache-Control: no-cache`，manifest 用正確嘅 content type。

### c. 每部電話

1. 用手機瀏覽器開 Vercel 嗰個網址（例如 https://disasterprep.vercel.app）。
2. 加入主畫面。舊嘅 GitHub Pages 圖示可以刪咗，用新圖示打開，清單會係空，重新入過資料。
3. 同步網址已經係 `/api/sync`，唔使改。填一次家庭密碼，撳「儲存同步設定」，再撳「立即同步」。
4. 見到「已同步」就得。之後都用主畫面圖示開。

冇網都可以改。返到網會按每項嘅最後修改時間合併，唔會整份覆蓋。刪除只會標「已刪除」，唔會喺 Notion 抹走嗰一列。第一次物品多，可能要再撳一次「立即同步」，直到顯示已同步。

頁面上線之後，GitHub repo **Settings → Pages** 可以關掉 GitHub Pages。

欄位對應：品名 ← name，Barcode ← barcode，數量 ← qty，位置 ← place（`27WW` / `33WW`），到期日 ← expiry，日期類型 ← dateType，備註 ← note，本地編號 ← id，最後修改 ← updatedAt，已刪除 ← deleted。
