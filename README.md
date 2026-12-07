# 讀書手帳

個人讀書網站，有四個頁面：

- **今天**：今天的課與行程、快到期的作業、考試倒數、各科上次上到哪。
- **每週行事曆**：橫軸是星期一到星期日，直軸是 07:00–23:00 的時間軸。顯示每週課表、自己加的行程和作業截止時間。
- **讀書進度**：每週的上課內容，可以依科目篩選，也可以按週瀏覽。
- **作業**：自己記的作業加上 NTU COOL 自動同步的作業，依截止日分組，可以打勾標記完成。

## 資料存在哪裡

| 內容 | 位置 | 誰會更新 |
|---|---|---|
| 課表、上課進度、手動作業 | `data/*.json` | Claude（你傳內容給它）或你自己改檔案 |
| NTU COOL 作業 | `data/cool.json` | GitHub Actions 每天自動同步 |
| 在網頁上新增／修改的內容 | `data/overlay.json`（有設定跨裝置同步時）或瀏覽器 localStorage | 你在網頁上操作 |

## 跨裝置同步

到網站「⚙ 設定 → 跨裝置同步」貼上 GitHub 權杖，在網頁上的變更（打勾、備註、新增作業／行程／考試）就會寫進 `data/overlay.json`，手機和電腦看到同一份。每台裝置都要設定一次。

建立權杖：
1. 打開 https://github.com/settings/personal-access-tokens/new
2. Repository access 選 **Only select repositories**，只勾 `reading-notebook`
3. Permissions 按 **＋ Add permissions** → 勾選 **Contents** → 把它的權限從 Read-only 改成 **Read and write**
4. Generate token，複製 `github_pat_` 開頭的字串貼到網站設定

權杖只存在該裝置的瀏覽器，請只在自己的裝置上設定。沒設定時，變更只存在那台裝置。

> ⚠️ 這個 repo 是公開的，`data/` 裡的內容任何人都看得到。

## 設定 NTU COOL 自動同步

NTU COOL 沒有開放學生自己產生存取權杖，所以改用「行事曆訂閱連結」同步。這個連結不需要 token，裡面有所有修課的作業和截止時間。

1. **用電腦**登入 [NTU COOL](https://cool.ntu.edu.tw)，點左側的「行事曆」。
2. 在頁面右下角（迷你月曆、行事曆清單下面）找到「**日曆摘要**」（英文介面是 *Calendar Feed*），點開後複製那串網址。網址會長得像 `https://cool.ntu.edu.tw/feeds/calendars/user_xxxxxxxx.ics`。
3. 到這個 repo 的 **Settings → Secrets and variables → Actions → New repository secret**：
   - Name：`COOL_ICS_URL`
   - Secret：貼上剛剛的網址
4. 到 **Actions → 同步 NTU COOL 作業 → Run workflow** 先手動跑一次，確認成功。

之後每天台灣時間 06:17 和 18:17 會自動同步，有變化才會 commit。COOL 行事曆上的考試（標題有「期中考」「期末考」「小考」「測驗」「exam」「midterm」「quiz」等字）也會一起抓下來，顯示在考試倒數。

- 拿到這個網址的人都看得到你的 COOL 行事曆，所以一定要放在 Secrets，不要貼在 repo 或其他地方。
- 行事曆訂閱不會告訴網站「你繳交了沒」，交完後在作業頁面自己打勾。
- 如果以後 COOL 開放存取權杖，也可以改設 `COOL_TOKEN`，這樣能自動判斷是否已繳交。

## 本機預覽

```bash
python3 -m http.server 8000
# 打開 http://localhost:8000
```

直接雙擊 `index.html` 會讀不到 `data/` 的檔案，一定要透過伺服器開啟。
