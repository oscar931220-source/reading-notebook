# 讀書手帳：給 Gemini（Gemini CLI）的說明

靜態網站（GitHub Pages），沒有後端。所有共用資料都在 `data/` 的 JSON 檔，改檔案再 push 就會更新網站。

## 檔案
- `index.html`、`styles.css`、`app.js`：網站本體
- `data/courses.json`：科目（`id`、`name`、`color`、`aliases`、`semester`、`credits`）。`aliases` 用來對應 NTU COOL 的課名。使用者也能在網站「設定 → 科目管理」新增／改名／改色／封存科目，這些改動存在 `data/overlay.json` 的 `courses`；要找某科的 id，兩邊都要看
- 學期：`overlay.json` 的 `settings.semesters`（`id`、`start`＝第 1 週星期一）與 `settings.currentSemester`。沒有學期欄位的資料視為 `115-1`。記讀書進度時用目前學期、沒封存的科目 id
- `data/schedule.json`：每週固定課表。`day` 1=週一 … 7=週日；`start`/`end` 為 `HH:MM`；`course` 為科目 id；`semester` 為學期（只在該學期期間出現）
- `data/progress.json`：上課進度紀錄（陣列，見下方格式）
- `data/assignments.json`：寫進 repo 的手動作業
- `data/cool.json`：由 GitHub Actions（`.github/workflows/sync-cool.yml`）自動產生，**不要手動改**。`assignments` 是作業，`events` 是 COOL 行事曆上的其他事件（`exam: true` 為考試）
- `data/gcal.json`：由 GitHub Actions（`scripts/sync-gcal.mjs`）從 Google 日曆 ICS 自動產生，**不要手動改**
- `data/overlay.json`：使用者在網頁上的新增／修改／刪除（跨裝置同步），由網站透過 GitHub API 寫入，**不要手動改**。格式同下方「本機資料」
- 考試：自己新增的考試是 `schedule.json` 或 overlay 裡 `kind: "exam"`、有 `date` 的事件

## push 之前
網站和 GitHub Actions 都會直接 commit 到 `main`（`overlay.json`、`cool.json`、`gcal.json`），push 前先 `git pull --rebase origin main`。

## 使用者的長期指示
- 讀書進度、作業、考試這類資料的更新，直接 commit 並 push 到 `main`（網站從 main 發布）。push 前先 `git pull --rebase origin main`。

## 使用者說「幫我記到讀書進度」時
在 `data/progress.json` 的陣列裡加一筆：

```json
{
  "id": "p-20261208-thermo",
  "course": "thermo",
  "date": "2026-12-08",
  "title": "Ch.6 熵",
  "content": "這堂課的內容，可多行，用 \n 換行",
  "next": "下次要接續或待釐清的地方（可省略）"
}
```

- `course` 必須是目前學期、未封存的科目 `id`（同時檢查 `data/courses.json` 與 `data/overlay.json`）
- `id` 要唯一，建議用 `p-日期-科目id`，同一天同科有兩筆就加 `-2`
- 只記使用者提供的內容，不要自己補沒上過的範圍；不確定的地方先問
- 寫完後確認 JSON 合法（`node -e "JSON.parse(require('fs').readFileSync('data/progress.json'))"`），再 commit 並 push

## 使用者匯出的「本機資料」JSON
格式是 `{ events, progress, assignments, settings }`，每個集合都有 `added`（新增項目）、`patch`（對 repo 項目的修改，key 為 id）、`removed`（刪除的 id）。要合併進 repo 時：
- `progress.added` 加進 `data/progress.json`
- `assignments.added` 加進 `data/assignments.json`
- `events.added` 裡 `day` 有值的是每週重複，加進 `data/schedule.json`
- `patch`／`removed` 套用到對應檔案中相同 id 的項目
- 合併後提醒使用者到網頁「設定 → 清除本機資料」，避免重複
