/*
  讀書手帳

  資料來源有兩層：
  1. repo 裡的 data/*.json：所有裝置共用（Claude 和 GitHub Actions 會更新這些檔案）
     - courses.json     科目與顏色
     - schedule.json    每週固定課表
     - progress.json    上課進度紀錄
     - assignments.json 手動作業（寫進 repo 的）
     - cool.json        NTU COOL 自動同步的作業
  2. 瀏覽器 localStorage：在網頁上新增／修改／刪除的內容，只存在這台裝置
     可以在「設定」匯出後交給 Claude 寫進 repo。
*/

const LOCAL_KEY = "study-planner-v1";
const DOW = ["一", "二", "三", "四", "五", "六", "日"];
const HOUR_START = 7;
const HOUR_END = 23;
const HOUR_PX = 52;
const COLLECTIONS = ["events", "progress", "assignments", "sessions", "courses"];

const data = {
  courses: [],
  schedule: [],
  progress: [],
  assignments: [],
  cool: { syncedAt: null, assignments: [] },
  gcal: { syncedAt: null, events: [] },
  loadError: ""
};

let local = loadLocal();

const ui = {
  weekStart: mondayOf(new Date()),
  progressCourse: "all",
  progressSemester: null,
  progressRead: "all", // all | todo | done：依「讀完了沒」篩選
  hwSelected: null, // 批次選取模式時是 Set
  timerWeek: mondayOf(new Date()),
  hwFilter: "todo",
  hwCourse: "all"
};

const app = document.getElementById("app");

/* ===================== Date helpers ===================== */

function pad(n) { return String(n).padStart(2, "0"); }
function fmtDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseDate(s) { return new Date(`${s}T00:00:00`); }
function todayStr() { return fmtDate(new Date()); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function mondayOf(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (x.getDay() + 6) % 7; // Monday = 0
  return addDays(x, -dow);
}
function isoDow(dateStr) { return ((parseDate(dateStr).getDay() + 6) % 7) + 1; } // 1..7, Monday = 1
function toMin(t) { const [h, m] = String(t || "0:0").split(":").map(Number); return h * 60 + (m || 0); }
function fromMin(m) { return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; }
function md(d) { return `${d.getMonth() + 1}/${d.getDate()}`; }
function mdDow(dateStr) { const d = parseDate(dateStr); return `${md(d)}（${DOW[(d.getDay() + 6) % 7]}）`; }

function weekNo(date) {
  const start = semesterById(semesterOf(fmtDate(date)))?.start;
  if (!start) return null;
  const diff = Math.floor((mondayOf(date) - mondayOf(parseDate(start))) / 86400000);
  const n = Math.floor(diff / 7) + 1;
  return n >= 1 && n <= 20 ? n : null;
}

/* ===================== Storage ===================== */

function emptyCollection() { return { added: [], patch: {}, removed: [] }; }

function normalizeLocal(v) {
  v = v && typeof v === "object" ? v : {};
  for (const key of COLLECTIONS) {
    v[key] ||= emptyCollection();
    v[key].added ||= [];
    v[key].patch ||= {};
    v[key].removed ||= [];
  }
  v.settings ||= {};
  v.settings.semesterStart ||= "2026-09-07";
  return v;
}

function loadLocal() {
  try { return normalizeLocal(JSON.parse(localStorage.getItem(LOCAL_KEY))); }
  catch { return normalizeLocal({}); }
}

let batching = false;
/** 一次改很多筆時只存一次 */
function withBatch(fn) {
  batching = true;
  try { fn(); } finally { batching = false; saveLocal(); }
}

function saveLocal() {
  if (batching) return;
  localStorage.setItem(LOCAL_KEY, JSON.stringify(local));
  if (syncEnabled()) {
    sync.meta.dirty = true;
    saveSyncMeta();
    setSyncStatus("pending");
    schedulePush();
  }
}

function uid(prefix) { return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`; }

/** base（repo 資料）+ 本機新增，再套用本機修改與刪除 */
function merged(name, base) {
  const col = local[name];
  const removed = new Set(col.removed);
  return [...base, ...col.added]
    .filter(item => !removed.has(item.id))
    .map(item => (col.patch[item.id] ? { ...item, ...col.patch[item.id] } : item));
}

function upsertItem(name, base, item) {
  const col = local[name];
  const inBase = base.some(b => b.id === item.id);
  if (inBase) {
    col.patch[item.id] = { ...(col.patch[item.id] || {}), ...item };
  } else {
    const i = col.added.findIndex(a => a.id === item.id);
    if (i >= 0) col.added[i] = { ...col.added[i], ...item };
    else col.added.push(item);
  }
  saveLocal();
}

function removeItem(name, id) {
  const col = local[name];
  const i = col.added.findIndex(a => a.id === id);
  if (i >= 0) col.added.splice(i, 1);
  // 一律記下刪除，跨裝置合併時才不會被另一台裝置的舊資料加回來
  if (!col.removed.includes(id)) col.removed.push(id);
  delete col.patch[id];
  saveLocal();
}

const coolBase = () => (data.cool.assignments || []).map(a => ({ ...a, source: "cool", done: a.done ?? !!a.submitted }));
const assignmentBase = () => [...data.assignments.map(a => ({ source: "manual", ...a })), ...coolBase()];

const allEvents = () => merged("events", data.schedule);

/** NTU COOL 行事曆上的非作業事件（考試、停課…），唯讀 */
const coolEventItems = () => (data.cool.events || []).map(e => ({
  id: e.id,
  title: e.title,
  courseName: e.courseName,
  date: e.start.slice(0, 10),
  start: e.allDay ? "" : e.start.slice(11, 16),
  end: e.allDay || !e.end ? "" : (e.end.slice(0, 10) === e.start.slice(0, 10) ? e.end.slice(11, 16) : "23:59"),
  allDay: !!e.allDay,
  kind: e.exam ? "exam" : "cool",
  url: e.url || "",
  source: "cool"
}));

/** Google 日曆同步過來的行程，唯讀 */
const gcalEventItems = () => (data.gcal.events || []).map(e => ({
  id: e.id,
  title: e.title,
  date: e.start.slice(0, 10),
  start: e.allDay ? "" : e.start.slice(11, 16),
  end: e.allDay || !e.end ? "" : (e.end.slice(0, 10) === e.start.slice(0, 10) ? e.end.slice(11, 16) : "23:59"),
  allDay: !!e.allDay,
  location: e.location || "",
  note: e.note || "",
  kind: e.exam ? "exam" : "gcal",
  url: e.url || "",
  source: "gcal"
}));
const allProgress = () => merged("progress", data.progress);
const allSessions = () => merged("sessions", []);
const allAssignments = () => merged("assignments", assignmentBase());

async function loadData() {
  const files = {
    courses: "data/courses.json",
    schedule: "data/schedule.json",
    progress: "data/progress.json",
    assignments: "data/assignments.json",
    cool: "data/cool.json",
    gcal: "data/gcal.json"
  };
  const optional = new Set(["gcal"]);
  await Promise.all(Object.entries(files).map(async ([key, path]) => {
    try {
      const res = await fetch(path, { cache: "no-store" });
      if (!res.ok) throw new Error(res.status);
      data[key] = await res.json();
    } catch {
      if (!optional.has(key)) {
        data.loadError = "有資料檔讀不到。若是直接雙擊打開 index.html，請改用 GitHub Pages 網址或本機伺服器開啟。";
      }
    }
  }));
}

/* ===================== 跨裝置同步（GitHub） ===================== */
/*
  設定 GitHub 權杖後，在網頁上的新增／修改會寫進 repo 的 data/overlay.json，
  其他裝置打開網站時會讀到同一份。沒設定時只存在這台裝置的 localStorage。
*/

const SYNC_CFG_KEY = "study-planner-sync";
const SYNC_META_KEY = "study-planner-sync-meta";
const OVERLAY_PATH = "data/overlay.json";

function loadJSON(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }

const sync = {
  cfg: loadJSON(SYNC_CFG_KEY),                              // { token, owner, repo, branch }
  meta: loadJSON(SYNC_META_KEY) || { sha: null, dirty: false },
  status: "off",
  message: "",
  timer: null,
  busy: false,
  again: false
};

function syncEnabled() { return !!(sync.cfg && sync.cfg.token && sync.cfg.owner && sync.cfg.repo); }
function saveSyncMeta() { localStorage.setItem(SYNC_META_KEY, JSON.stringify(sync.meta)); }

function guessRepo() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
  const repo = location.pathname.split("/").filter(Boolean)[0];
  return m && repo ? `${m[1]}/${repo}` : "";
}

const SYNC_TEXT = {
  off: "只存在這台裝置",
  loading: "同步中…",
  pending: "等待儲存…",
  saving: "儲存中…",
  ok: "已同步",
  error: "同步失敗"
};

function setSyncStatus(status, message = "") {
  sync.status = status;
  sync.message = message;
  const el = document.getElementById("syncStatus");
  if (el) {
    el.dataset.state = status;
    el.querySelector(".nav-label").textContent = SYNC_TEXT[status];
    el.title = message ? `${SYNC_TEXT[status]}：${message}` : SYNC_TEXT[status];
  }
  const text = document.getElementById("syncStatusText");
  if (text) text.textContent = message ? `${SYNC_TEXT[status]}：${message}` : SYNC_TEXT[status];
}

async function ghApi(path, options = {}) {
  const { owner, repo, token } = sync.cfg;
  return fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${path}`, {
    cache: "no-store",
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {})
    }
  });
}

async function httpError(res) {
  let detail = "";
  try { detail = (await res.json()).message || ""; } catch { /* ignore */ }
  const msg =
    res.status === 401 ? "權杖無效或已過期" :
    res.status === 403 ? "權杖沒有寫入這個 repo 的權限" :
    res.status === 404 ? "找不到 repo，或權杖沒有這個 repo 的權限" :
    `GitHub 回應 ${res.status}${detail ? `（${detail}）` : ""}`;
  const err = new Error(msg);
  err.status = res.status;
  return err;
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

async function fetchRemoteOverlay() {
  const ref = encodeURIComponent(sync.cfg.branch || "main");
  const res = await ghApi(`/contents/${OVERLAY_PATH}?ref=${ref}`);
  if (res.status === 404) {
    // 檔案還不存在（第一次同步）；但要先確認 repo 本身讀得到
    const repoRes = await ghApi("");
    if (!repoRes.ok) throw await httpError(repoRes);
    return { sha: null, data: null };
  }
  if (!res.ok) throw await httpError(res);
  const json = await res.json();
  return { sha: json.sha, data: normalizeLocal(JSON.parse(b64decode(json.content))) };
}

/** 合併兩份本機資料；b 的修改優先，刪除取聯集 */
function mergeOverlays(a, b) {
  a = normalizeLocal(structuredClone(a));
  b = normalizeLocal(structuredClone(b));
  const out = normalizeLocal({ settings: { ...a.settings, ...b.settings } });
  for (const key of COLLECTIONS) {
    const removed = [...new Set([...a[key].removed, ...b[key].removed])];
    const gone = new Set(removed);
    const added = new Map();
    for (const item of [...a[key].added, ...b[key].added]) added.set(item.id, { ...(added.get(item.id) || {}), ...item });
    const patch = { ...a[key].patch };
    for (const [id, p] of Object.entries(b[key].patch)) patch[id] = { ...(patch[id] || {}), ...p };
    out[key] = {
      added: [...added.values()].filter(x => !gone.has(x.id)),
      patch: Object.fromEntries(Object.entries(patch).filter(([id]) => !gone.has(id))),
      removed
    };
  }
  return out;
}

function storeLocalOnly() { localStorage.setItem(LOCAL_KEY, JSON.stringify(local)); }

function rerenderIfIdle(before) {
  if (JSON.stringify(local) !== before && !document.querySelector("dialog[open]")) render();
}

async function pullSync() {
  if (!syncEnabled() || sync.busy) return;
  sync.busy = true;
  setSyncStatus("loading");
  const before = JSON.stringify(local);
  let needPush = false;
  try {
    const remote = await fetchRemoteOverlay();
    sync.meta.sha = remote.sha;
    if (sync.meta.dirty) {
      // 這台裝置有還沒存上去的變更：和雲端合併後再存
      const mergedData = remote.data ? mergeOverlays(remote.data, local) : local;
      local = mergedData;
      if (remote.data && JSON.stringify(mergedData) === JSON.stringify(remote.data)) sync.meta.dirty = false;
      else needPush = true;
    } else if (remote.data) {
      local = remote.data;
    }
    saveSyncMeta();
    storeLocalOnly();
    setSyncStatus(needPush ? "pending" : "ok");
  } catch (err) {
    setSyncStatus("error", err.message);
  } finally {
    sync.busy = false;
  }
  rerenderIfIdle(before);
  if (needPush) await pushSync();
}

async function pushSync() {
  if (!syncEnabled()) return;
  if (sync.busy) { sync.again = true; return; }
  sync.busy = true;
  setSyncStatus("saving");
  const before = JSON.stringify(local);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const body = {
        message: "更新讀書手帳資料（網頁）",
        content: b64encode(JSON.stringify(local, null, 2) + "\n"),
        branch: sync.cfg.branch || "main"
      };
      if (sync.meta.sha) body.sha = sync.meta.sha;
      const res = await ghApi(`/contents/${OVERLAY_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      if (res.ok) {
        const json = await res.json();
        sync.meta = { sha: json.content.sha, dirty: false };
        saveSyncMeta();
        setSyncStatus("ok");
        return;
      }
      if (res.status === 409 || res.status === 422) {
        // 別台裝置剛存過：抓最新版合併後再試
        const remote = await fetchRemoteOverlay();
        if (remote.data) local = mergeOverlays(remote.data, local);
        sync.meta.sha = remote.sha;
        saveSyncMeta();
        storeLocalOnly();
        continue;
      }
      throw await httpError(res);
    }
    throw new Error("和其他裝置的變更衝突，請稍後按「立即同步」");
  } catch (err) {
    setSyncStatus("error", err.message);
  } finally {
    sync.busy = false;
    rerenderIfIdle(before);
    if (sync.again) { sync.again = false; schedulePush(); }
  }
}

function schedulePush() {
  clearTimeout(sync.timer);
  sync.timer = setTimeout(pushSync, 1200);
}

async function connectSync(form) {
  const token = form.syncToken.value.trim();
  const [owner, repo] = form.syncRepo.value.trim().replace(/^https?:\/\/github\.com\//, "").split("/");
  if (!token || !owner || !repo) { toast("請填寫權杖和 repo（帳號/名稱）"); return; }
  sync.cfg = { token, owner, repo, branch: "main" };
  setSyncStatus("loading");
  try {
    const res = await ghApi("");
    if (!res.ok) throw await httpError(res);
    const info = await res.json();
    sync.cfg.branch = info.default_branch || "main";
  } catch (err) {
    sync.cfg = null;
    setSyncStatus("off");
    toast(`連線失敗：${err.message}`);
    return;
  }
  localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(sync.cfg));
  // 第一次連線：把這台裝置原本的資料一起合併上去
  sync.meta = { sha: null, dirty: true };
  saveSyncMeta();
  form.syncToken.value = "";
  renderSyncSettings();
  await pullSync();
  renderSyncSettings();
  toast(sync.status === "error" ? `同步失敗：${sync.message}` : "已連線，開始跨裝置同步");
}

function disconnectSync() {
  localStorage.removeItem(SYNC_CFG_KEY);
  localStorage.removeItem(SYNC_META_KEY);
  sync.cfg = null;
  sync.meta = { sha: null, dirty: false };
  setSyncStatus("off");
  renderSyncSettings();
  toast("已中斷同步，資料保留在這台裝置");
}

/* ===================== 學期 ===================== */

const FIRST_SEMESTER = "115-1";
const itemSemester = x => (x && x.semester) || FIRST_SEMESTER;

/** 所有學期（依開始日期排序）。舊資料沒有學期清單時，用「第 1 週星期一」建立第一個學期 */
function semesters() {
  const list = Array.isArray(local.settings.semesters) && local.settings.semesters.length
    ? local.settings.semesters
    : [{ id: FIRST_SEMESTER, start: local.settings.semesterStart || "2026-09-07" }];
  return [...list].sort((a, b) => a.start.localeCompare(b.start));
}
function semesterById(id) { return semesters().find(s => s.id === id) || null; }
function currentSemesterId() {
  const list = semesters();
  return list.some(s => s.id === local.settings.currentSemester) ? local.settings.currentSemester : list[list.length - 1].id;
}
/** 某一天屬於哪個學期：開始日期 ≤ 那天的最後一個學期 */
function semesterOf(dateStr) {
  const list = semesters();
  let cur = list[0];
  for (const s of list) if (s.start <= dateStr) cur = s;
  return cur.id;
}
/** 單次行程看日期；每週重複的課只在它所屬的學期期間出現 */
function occursOn(ev, ds) {
  if (ev.date) return ev.date === ds;
  return Number(ev.day) === isoDow(ds) && itemSemester(ev) === semesterOf(ds);
}

/* ===================== Courses ===================== */

const COURSE_PALETTE = ["#2f5d50", "#8c2f39", "#2f5f8a", "#9a5a12", "#6b4f8a", "#3f6e2f", "#7a4a2a", "#1f6e74", "#a23b5e", "#4a5a8c", "#5e6b2a", "#8a3f1f"];

const allCourses = () => merged("courses", data.courses);
const coursesOf = sem => allCourses().filter(c => itemSemester(c) === sem);
/** 目前學期、沒有封存的科目：用在選單和總覽 */
const activeCourses = () => coursesOf(currentSemesterId()).filter(c => !c.archived);

function courseById(id) { return allCourses().find(c => c.id === id) || null; }

/** 用科目 id、名稱或 NTU COOL 的課名找出對應科目 */
function resolveCourse(item) {
  if (item.course) {
    const byId = courseById(item.course);
    if (byId) return byId;
  }
  const name = item.courseName || item.course || "";
  if (!name) return null;
  const match = c => [c.name, ...(c.aliases || [])].some(n => n && (name.includes(n) || n.includes(name)));
  // 先找目前學期的科目，找不到再找舊學期
  return activeCourses().find(match) || allCourses().find(match) || null;
}

function courseLabel(item) {
  const c = resolveCourse(item);
  return c ? c.name : (item.courseName || item.course || "");
}

function courseTag(item) {
  const label = courseLabel(item);
  if (!label) return "";
  const c = resolveCourse(item);
  return `<span class="course-tag" style="--c:${c ? c.color : "var(--muted)"}">${esc(label)}</span>`;
}

function courseOptions(selected, { allowEmpty = true } = {}) {
  const list = activeCourses();
  const old = selected && !list.some(c => c.id === selected) ? courseById(selected) : null;
  if (old) list.unshift(old);
  const opts = list.map(c => `<option value="${esc(c.id)}" ${c.id === selected ? "selected" : ""}>${esc(c.name)}${c === old ? `（${esc(itemSemester(c))}${c.archived ? "・已封存" : ""}）` : ""}</option>`);
  return (allowEmpty ? `<option value="">（無）</option>` : "") + opts.join("");
}

/* ===================== Utilities ===================== */

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch { return ""; }
}

let toastTimer;
function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  // 用 popover 放到最上層，對話框開著時也看得到
  if (el.showPopover) {
    try { if (el.matches(":popover-open")) el.hidePopover(); el.showPopover(); } catch { /* 舊瀏覽器 */ }
  }
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => { if (!el.classList.contains("show") && el.hidePopover) try { el.hidePopover(); } catch { /* ignore */ } }, 250);
  }, 2400);
}

function notice() {
  return data.loadError ? `<div class="notice">${esc(data.loadError)}</div>` : "";
}

/* ===================== Router ===================== */

function route() {
  const name = (location.hash.replace(/^#\/?/, "").split("/")[0]) || "today";
  return ["today", "calendar", "progress", "homework"].includes(name) ? name : "today";
}

function render() {
  const r = route();
  document.querySelectorAll(".nav a").forEach(a => a.classList.toggle("active", a.dataset.route === r));
  if (r === "today") renderToday();
  else if (r === "calendar") renderCalendar();
  else if (r === "progress") renderProgress();
  else renderHomework();
}

/* ===================== Today ===================== */

function renderToday() {
  const now = new Date();
  const ds = todayStr();
  const dow = isoDow(ds);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const h = now.getHours();
  const greet = h < 5 ? "夜深了" : h < 11 ? "早安" : h < 14 ? "午安" : h < 18 ? "下午好" : "晚安";
  const wn = weekNo(now);

  // 今天的課與行程
  const todays = [
    ...allEvents().filter(ev => occursOn(ev, ds)),
    ...coolEventItems().filter(ev => ev.date === ds),
    ...gcalEventItems().filter(ev => ev.date === ds)
  ];
  const allDay = todays.filter(ev => ev.allDay || !ev.start);
  const timed = todays.filter(ev => !ev.allDay && ev.start).sort((a, b) => toMin(a.start) - toMin(b.start));
  let nextMarked = false;
  const rows = timed.map(ev => {
    const s = toMin(ev.start);
    const e = ev.end ? toMin(ev.end) : s + 60;
    const c = resolveCourse(ev);
    let state = "";
    let badge = "";
    if (e <= nowMin) state = "past";
    else if (s <= nowMin) { state = "now"; badge = `<span class="sched-badge now">進行中</span>`; }
    else if (!nextMarked) { nextMarked = true; state = "next"; badge = `<span class="sched-badge">下一個 · ${s - nowMin >= 60 ? `${Math.floor((s - nowMin) / 60)} 小時後` : `${s - nowMin} 分鐘後`}</span>`; }
    const isCool = ev.source === "cool";
    const isGcal = ev.source === "gcal";
    const act = isCool ? "open-cool-event" : isGcal ? "open-gcal-event" : "edit-event";
    const col = c ? c.color : ev.kind === "exam" ? "var(--wine)" : isGcal ? "#2b6cb0" : "var(--gold)";
    return `
      <li class="sched-item ${state} ${ev.kind === "exam" ? "exam" : ""}" style="--c:${col}">
        <span class="sched-time">${esc(ev.start)}<small>${esc(ev.end || "")}</small></span>
        <button class="sched-main" data-action="${act}" data-id="${esc(ev.id)}" data-date="${ds}">
          <span class="sched-title">${ev.kind === "exam" ? "📝 " : ""}${esc(ev.title)}</span>
          ${ev.location ? `<span class="sched-loc">${esc(ev.location)}</span>` : ""}
        </button>
        ${badge}
      </li>`;
  }).join("");

  const schedPanel = `
    <section class="panel">
      <div class="section-head">
        <h2>今天的行程</h2>
        <a class="text-link" href="#/calendar">看整週 →</a>
      </div>
      ${allDay.length ? `<div class="chips allday-chips">${allDay.map(ev => `<span class="chip-static ${ev.kind === "exam" ? "exam" : ""}">${ev.kind === "exam" ? "📝 " : ""}${esc(ev.title)}</span>`).join("")}</div>` : ""}
      ${timed.length ? `<ul class="sched-list">${rows}</ul>` : `
        <div class="empty small-empty">
          <p>今天沒有排課。</p>
          <button class="btn btn-sm" data-action="new-event">＋ 新增行程</button>
        </div>`}
    </section>`;

  // 作業
  const todo = allAssignments().filter(a => !a.done && !a.ignored && a.due);
  const dueMs = a => new Date(a.due.length > 10 ? a.due : `${a.due}T23:59:59`).getTime();
  const tomorrow = fmtDate(addDays(now, 1));
  const overdue = todo.filter(a => dueMs(a) < now.getTime());
  const soon = todo
    .filter(a => dueMs(a) >= now.getTime() && a.due.slice(0, 10) <= fmtDate(addDays(now, 2)))
    .sort((a, b) => a.due.localeCompare(b.due));
  const hwRow = a => {
    const info = dueInfo(a);
    const url = safeUrl(a.url);
    return `
      <li class="mini-hw">
        <button class="hw-check" data-action="toggle-homework" data-id="${esc(a.id)}" aria-pressed="false" aria-label="標記為完成">✓</button>
        <span class="mini-hw-main">
          <span class="hw-title">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(a.title)} ↗</a>` : esc(a.title)}</span>
          <span class="hw-meta">${courseTag(a)}</span>
        </span>
        <span class="hw-due ${info.cls}"><span class="left">${esc(a.due.slice(0, 10) === ds ? info.left : a.due.slice(0, 10) === tomorrow ? `明天${a.due.length > 10 ? ` ${a.due.slice(11, 16)}` : ""}` : info.left)}</span></span>
      </li>`;
  };
  const hwPanel = `
    <section class="panel">
      <div class="section-head">
        <h2>快到期的作業</h2>
        <a class="text-link" href="#/homework">全部作業 →</a>
      </div>
      ${overdue.length ? `<a class="overdue-alert" href="#/homework">⚠ 有 ${overdue.length} 項作業已逾期，記得處理或打勾</a>` : ""}
      ${soon.length ? `<ul class="mini-hw-list">${soon.map(hwRow).join("")}</ul>` : `<p class="hint">這三天沒有作業要交 🎉</p>`}
    </section>`;

  // 考試
  const examPanel = `<section class="panel">${examSection(4)}</section>`;

  // 各科停點
  const entries = allProgress().sort((a, b) => b.date.localeCompare(a.date));
  const latest = activeCourses().map(c => ({ c, e: entries.find(x => resolveCourse(x)?.id === c.id) })).filter(x => x.e);
  const progPanel = `
    <section class="panel">
      <div class="section-head">
        <h2>各科上次上到哪</h2>
        <a class="text-link" href="#/progress">讀書進度 →</a>
      </div>
      ${latest.length ? `<ul class="prog-list">${latest.map(({ c, e }) => `
        <li>
          <button class="prog-item" style="--c:${c.color}" data-action="goto-progress" data-course="${esc(c.id)}">
            <span class="prog-head">${courseTag(e)}<span class="prog-date">${mdDow(e.date)}</span></span>
            <span class="prog-title">${esc(e.title || e.content.split("\n")[0])}</span>
            ${e.next ? `<span class="prog-next">下次：${esc(e.next)}</span>` : ""}
          </button>
        </li>`).join("")}</ul>` : `<p class="hint">還沒有上課紀錄。到「讀書進度」點「✨ Gemini 記進度」，上傳照片或貼上筆記就能自動整理。</p>`}
    </section>`;

  app.innerHTML = `
    ${notice()}
    <div class="page-head">
      <div>
        <p class="eyebrow">${now.getFullYear()}/${mdDow(ds)}${wn ? ` · 第 ${wn} 週` : ""}</p>
        <h1 class="display">${greet}</h1>
      </div>
    </div>
    <div class="today-grid">
      ${schedPanel}
      ${hwPanel}
      ${examPanel}
      ${progPanel}
    </div>
  `;
}

/* ===================== Calendar ===================== */

function layoutLanes(items) {
  items.sort((a, b) => a.s - b.s || b.e - a.e);
  const clusters = [];
  let current = [];
  let currentEnd = -1;
  for (const it of items) {
    if (current.length && it.s >= currentEnd) { clusters.push(current); current = []; currentEnd = -1; }
    current.push(it);
    currentEnd = Math.max(currentEnd, it.e);
  }
  if (current.length) clusters.push(current);
  for (const cluster of clusters) {
    const lanes = [];
    for (const it of cluster) {
      let lane = lanes.findIndex(end => end <= it.s);
      if (lane < 0) { lane = lanes.length; lanes.push(0); }
      lanes[lane] = it.e;
      it.lane = lane;
    }
    cluster.forEach(it => { it.lanes = lanes.length; });
  }
  return items;
}

function renderCalendar() {
  const ws = ui.weekStart;
  const days = Array.from({ length: 7 }, (_, i) => addDays(ws, i));
  const today = todayStr();
  const hours = HOUR_END - HOUR_START;
  const minTop = HOUR_START * 60;
  const maxBottom = HOUR_END * 60;
  const events = allEvents();
  const coolEvents = coolEventItems();
  const gcalEvents = gcalEventItems();
  const assignments = allAssignments();
  const wn = weekNo(ws);
  const allDayCells = [];
  const thisWeek = fmtDate(ws) === fmtDate(mondayOf(new Date()));

  const columns = days.map((d, i) => {
    const ds = fmtDate(d);
    const items = [];

    const allDay = [];

    [...events.filter(ev => occursOn(ev, ds)), ...coolEvents.filter(ev => ev.date === ds), ...gcalEvents.filter(ev => ev.date === ds)]
      .forEach(ev => {
        if (ev.allDay || !ev.start) { allDay.push({ type: "event", ev }); return; }
        const s = Math.max(minTop, toMin(ev.start));
        const e = Math.min(maxBottom, Math.max(s + 30, toMin(ev.end || fromMin(toMin(ev.start) + 60))));
        if (s < maxBottom) items.push({ type: "event", ev, s, e });
      });

    assignments
      .filter(a => a.due && !a.ignored && a.due.slice(0, 10) === ds)
      .forEach(a => {
        if (a.due.length <= 10) { allDay.push({ type: "due", a }); return; }
        const t = toMin(a.due.slice(11, 16));
        const s = Math.min(Math.max(minTop, t - 30), maxBottom - 30);
        items.push({ type: "due", a, s, e: s + 30 });
      });

    allDayCells.push(`<div class="cal-allday-cell">${allDay.map(it => calChip(it, ds)).join("")}</div>`);

    layoutLanes(items);

    const blocks = items.map(it => {
      const top = ((it.s - minTop) / 60) * HOUR_PX;
      const height = Math.max(22, ((it.e - it.s) / 60) * HOUR_PX - 2);
      const width = 100 / it.lanes;
      const pos = `top:${top}px;height:${height}px;left:calc(${it.lane * width}% + 3px);width:calc(${width}% - 6px)`;

      if (it.type === "due") {
        const a = it.a;
        return `<button class="cal-event due ${a.done ? "done" : ""}" style="${pos}" data-action="goto-homework" title="${esc(`截止：${a.title}`)}">⏰ ${esc(a.title)}</button>`;
      }

      const ev = it.ev;
      const c = resolveCourse(ev);
      const minutes = it.e - it.s;
      const isExam = ev.kind === "exam";
      const isCool = ev.source === "cool";
      const isGcal = ev.source === "gcal";
      const cls = isExam ? "exam" : isGcal ? "plain gcal" : isCool ? "plain cool" : c ? "" : "plain";
      const act = isCool ? "open-cool-event" : isGcal ? "open-gcal-event" : "edit-event";
      const tip = `${ev.title}${isCool && ev.courseName ? `（${ev.courseName}）` : isGcal ? "（Google 日曆）" : ""}`;
      return `
        <button class="cal-event ${cls}" style="${pos};${c && !isCool && !isGcal ? `--c:${c.color}` : ""}"
          data-action="${act}" data-id="${esc(ev.id)}" data-date="${ds}"
          title="${esc(tip)}">
          <span class="ev-title">${isExam ? "📝 " : ""}${esc(ev.title)}</span>
          ${minutes >= 45 ? `<span class="ev-time">${esc(ev.start)}–${esc(ev.end)}</span>` : ""}
          ${minutes >= 75 && ev.location ? `<span class="ev-loc">${esc(ev.location)}</span>` : ""}
        </button>`;
    }).join("");

    let nowLine = "";
    if (ds === today) {
      const now = new Date();
      const m = now.getHours() * 60 + now.getMinutes();
      if (m >= minTop && m <= maxBottom) nowLine = `<div class="now-line" style="top:${((m - minTop) / 60) * HOUR_PX}px"></div>`;
    }

    return `<div class="cal-day ${ds === today ? "today" : ""}" data-action="new-event-at" data-date="${ds}">${blocks}${nowLine}</div>`;
  }).join("");

  const heads = days.map((d, i) => `
    <div class="cal-dayhead ${i >= 5 ? "weekend" : ""} ${fmtDate(d) === today ? "today" : ""}">
      <div class="dow">星期${DOW[i]}</div>
      <div class="dnum">${d.getDate()}</div>
    </div>`).join("");

  const times = Array.from({ length: hours }, (_, i) =>
    i === 0 ? "" : `<span style="top:${i * HOUR_PX}px">${pad(HOUR_START + i)}:00</span>`).join("");

  const weekDates = days.map(fmtDate);
  const usedCourses = allCourses().filter(c => events.some(ev => resolveCourse(ev)?.id === c.id && weekDates.some(d => occursOn(ev, d))));
  const end = addDays(ws, 6);

  app.innerHTML = `
    ${notice()}
    <div class="page-head">
      <div>
        <h1 class="display">每週行事曆</h1>
        <p class="subtitle">點空白處新增行程，點行程可以修改。</p>
      </div>
      <div class="spacer"></div>
      <div class="week-nav">
        <button class="icon-btn" data-action="week-prev" aria-label="上一週">‹</button>
        <button class="btn" data-action="week-today" ${thisWeek ? "disabled" : ""}>本週</button>
        <button class="icon-btn" data-action="week-next" aria-label="下一週">›</button>
        <span class="week-label">${ws.getFullYear()}/${md(ws)} – ${md(end)}${wn ? `<small>第 ${wn} 週</small>` : ""}</span>
      </div>
      <button class="btn btn-primary" data-action="new-event">＋ 新增行程</button>
    </div>

    <div class="cal-scroll">
      <div class="cal" style="--hours:${hours};--hour-px:${HOUR_PX}px">
        <div class="cal-head"><div></div>${heads}</div>
        ${allDayCells.some(cell => cell.includes("cal-chip")) ? `<div class="cal-allday"><div class="cal-allday-label">整天</div>${allDayCells.join("")}</div>` : ""}
        <div class="cal-body">
          <div class="cal-times">${times}</div>
          ${columns}
        </div>
      </div>
    </div>

    <div class="legend">
      ${usedCourses.map(c => `<span><i style="--c:${c.color}"></i>${esc(c.name)}</span>`).join("")}
      <span><i class="plain"></i>其他行程</span>
      <span><i class="gcal"></i>Google 日曆</span>
      <span><i class="exam"></i>考試</span>
      <span><i class="due"></i>作業截止</span>
    </div>
  `;
}

/** 「整天」那一列的小標籤 */
function calChip(it, ds) {
  if (it.type === "due") {
    const a = it.a;
    return `<button class="cal-chip due ${a.done ? "done" : ""}" data-action="goto-homework" title="${esc(`截止：${a.title}`)}">⏰ ${esc(a.title)}</button>`;
  }
  const ev = it.ev;
  const isCool = ev.source === "cool";
  const isGcal = ev.source === "gcal";
  const cls = ev.kind === "exam" ? "exam" : isGcal ? "plain gcal" : "plain";
  const act = isCool ? "open-cool-event" : isGcal ? "open-gcal-event" : "edit-event";
  return `<button class="cal-chip ${cls}" data-action="${act}" data-id="${esc(ev.id)}" data-date="${ds}" title="${esc(ev.title)}">${ev.kind === "exam" ? "📝 " : ""}${esc(ev.title)}</button>`;
}

function openEventDialog({ id = "", date = todayStr(), start = "09:00", end = "10:00", kind = "" } = {}) {
  const dlg = document.getElementById("eventDialog");
  const form = dlg.querySelector("form");
  form.reset();
  form.querySelector(".form-error").textContent = "";
  const ev = id ? allEvents().find(e => e.id === id) : null;

  form.course.innerHTML = courseOptions(ev?.course || "");
  form.id.value = ev?.id || "";
  form.title.value = ev?.title || "";
  form.date.value = ev?.date || date;
  form.start.value = ev?.start || start;
  form.end.value = ev?.end || end;
  form.weekly.checked = ev ? !ev.date : false;
  form.kind.value = (ev ? ev.kind : kind) === "exam" ? "exam" : "";
  form.location.value = ev?.location || "";
  form.note.value = ev?.note || "";

  dlg.querySelector("#eventDialogTitle").textContent = ev ? (ev.kind === "exam" ? "修改考試" : "修改行程") : (kind === "exam" ? "新增考試" : "新增行程");
  dlg.querySelector('[data-action="delete-event"]').hidden = !ev;
  dlg.showModal();
  form.title.focus();
}

function saveEvent(form) {
  const err = form.querySelector(".form-error");
  const title = form.title.value.trim();
  const date = form.date.value;
  const start = form.start.value;
  const end = form.end.value;
  if (!title || !date || !start || !end) { err.textContent = "請填寫名稱、日期與時間。"; return; }
  if (toMin(end) <= toMin(start)) { err.textContent = "結束時間要晚於開始時間。"; return; }

  const isExam = form.kind.value === "exam";
  const weekly = form.weekly.checked && !isExam; // 考試是單次事件
  const item = {
    id: form.id.value || uid("ev"),
    title,
    course: form.course.value || "",
    start,
    end,
    location: form.location.value.trim(),
    note: form.note.value.trim(),
    kind: isExam ? "exam" : form.course.value ? "class" : "other",
    day: weekly ? isoDow(date) : null,
    date: weekly ? null : date,
    semester: weekly ? semesterOf(date) : null
  };
  upsertItem("events", data.schedule, item);
  document.getElementById("eventDialog").close();
  ui.weekStart = mondayOf(parseDate(date));
  toast(form.id.value ? "行程已更新" : "已新增行程");
  render();
}

/* ===================== 讀書計時 ===================== */
/*
  計時中的狀態只存在這台裝置（study-timer）；按「結束」後才存成一筆讀書紀錄（sessions），會跨裝置同步。
*/

const TIMER_KEY = "study-timer";
let timer = loadJSON(TIMER_KEY); // { course, startedAt, accumulated, running, firstStart }

function saveTimer() {
  if (timer) localStorage.setItem(TIMER_KEY, JSON.stringify(timer));
  else localStorage.removeItem(TIMER_KEY);
}

function timerElapsedMs() {
  if (!timer) return 0;
  return timer.accumulated + (timer.running ? Date.now() - timer.startedAt : 0);
}

function fmtClock(ms) {
  const sec = Math.floor(ms / 1000);
  return `${pad(Math.floor(sec / 3600))}:${pad(Math.floor(sec / 60) % 60)}:${pad(sec % 60)}`;
}

function fmtDur(min) {
  min = Math.round(min);
  if (min < 60) return `${min} 分`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} 小時 ${m} 分` : `${h} 小時`;
}

function fmtHoursShort(min) {
  if (!min) return "";
  return min < 60 ? `${Math.round(min)}m` : `${(min / 60).toFixed(min % 60 ? 1 : 0)}h`;
}

function timerStart(course) {
  if (!course) { toast("先選擇科目"); return; }
  const now = Date.now();
  timer = { course, startedAt: now, accumulated: 0, running: true, firstStart: now };
  saveTimer();
  updateTimerUI();
  render();
}

function timerPause() {
  if (!timer?.running) return;
  timer.accumulated += Date.now() - timer.startedAt;
  timer.running = false;
  saveTimer();
  render();
}

function timerResume() {
  if (!timer || timer.running) return;
  timer.startedAt = Date.now();
  timer.running = true;
  saveTimer();
  render();
}

function timerStop() {
  if (!timer) return;
  const minutes = Math.round(timerElapsedMs() / 60000);
  const first = new Date(timer.firstStart);
  const course = timer.course;
  timer = null;
  saveTimer();
  updateTimerUI();
  if (minutes < 1) { toast("不到 1 分鐘，這次不記錄"); render(); return; }
  upsertItem("sessions", [], {
    id: uid("s"),
    course,
    date: fmtDate(first),
    start: `${pad(first.getHours())}:${pad(first.getMinutes())}`,
    minutes
  });
  toast(`已記錄：${courseById(course)?.name || ""} ${fmtDur(minutes)}`);
  render();
}

/** 每秒更新計時數字、側邊欄小計時器和分頁標題（不重畫整頁） */
function updateTimerUI() {
  const ms = timerElapsedMs();
  const display = document.getElementById("timerDisplay");
  if (display) display.textContent = fmtClock(ms);
  const ind = document.getElementById("timerIndicator");
  if (ind) {
    ind.hidden = !timer;
    if (timer) {
      const c = courseById(timer.course);
      ind.dataset.running = String(timer.running);
      ind.querySelector(".nav-label").textContent = `${c ? c.name : "計時"} ${fmtClock(ms)}`;
      ind.title = `${c ? c.name : "計時"} ${fmtClock(ms)}${timer.running ? "" : "（暫停中）"}`;
    }
  }
  document.title = timer ? `${timer.running ? "⏱" : "⏸"} ${fmtClock(ms)} · 讀書手帳` : "讀書手帳";
}

function renderTimerPanel() {
  const ws = ui.timerWeek;
  const we = addDays(ws, 6);
  const wsStr = fmtDate(ws);
  const weStr = fmtDate(we);
  const sessions = allSessions();
  const inWeek = (s, a, b) => s.date >= a && s.date <= b;
  const week = sessions.filter(s => inWeek(s, wsStr, weStr));
  const prevWs = addDays(ws, -7);
  const prevTotal = sessions.filter(s => inWeek(s, fmtDate(prevWs), fmtDate(addDays(prevWs, 6)))).reduce((n, s) => n + s.minutes, 0);
  const total = week.reduce((n, s) => n + s.minutes, 0);
  const isThisWeek = wsStr === fmtDate(mondayOf(new Date()));
  const wn = weekNo(ws);
  const today = todayStr();

  // 每天
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = fmtDate(addDays(ws, i));
    return { d, min: week.filter(s => s.date === d).reduce((n, s) => n + s.minutes, 0), label: DOW[i] };
  });
  const maxDay = Math.max(60, ...days.map(x => x.min));
  const dayChart = `
    <div class="day-chart" role="img" aria-label="本週每天讀書時間">
      ${days.map(x => `
        <div class="day-col ${x.d === today ? "today" : ""}" title="${mdDow(x.d)}：${x.min ? fmtDur(x.min) : "沒有紀錄"}">
          <span class="day-val">${fmtHoursShort(x.min)}</span>
          <span class="day-bar-wrap"><span class="day-bar" style="height:${(x.min / maxDay) * 100}%"></span></span>
          <span class="day-label">${x.label}</span>
        </div>`).join("")}
    </div>`;

  // 各科
  const byCourse = new Map();
  for (const s of week) byCourse.set(s.course, (byCourse.get(s.course) || 0) + s.minutes);
  const rows = [...byCourse.entries()].sort((a, b) => b[1] - a[1]);
  const maxCourse = Math.max(1, ...rows.map(r => r[1]));
  const courseBars = rows.length ? `
    <ul class="course-bars">
      ${rows.map(([id, min]) => {
        const c = courseById(id);
        return `
          <li>
            <span class="cb-name">${esc(c ? c.name : id)}</span>
            <span class="cb-track"><span class="cb-fill" style="width:${(min / maxCourse) * 100}%;--c:${c ? c.color : "var(--muted)"}"></span></span>
            <span class="cb-val">${fmtDur(min)}</span>
          </li>`;
      }).join("")}
    </ul>` : `<p class="hint">${isThisWeek ? "這週還沒有計時紀錄，選一科按「開始」吧。" : "這週沒有計時紀錄。"}</p>`;

  const diff = total - prevTotal;
  const compare = prevTotal || total
    ? `上週 ${fmtDur(prevTotal)}${diff ? ` · ${diff > 0 ? "多" : "少"} ${fmtDur(Math.abs(diff))}` : " · 一樣"}`
    : "";

  // 計時器
  const running = timer?.running;
  const paused = timer && !timer.running;
  const tc = timer ? courseById(timer.course) : null;
  const controls = !timer ? `
      <select id="timerCourse" class="input" aria-label="計時科目">
        ${courseOptions(ui.progressCourse !== "all" ? ui.progressCourse : (local.settings.lastTimerCourse || ""), { allowEmpty: false })}
      </select>
      <button class="btn btn-primary" data-action="timer-start">▶ 開始</button>` : `
      <span class="timer-course" style="--c:${tc ? tc.color : "var(--muted)"}">${esc(tc ? tc.name : "")}</span>
      ${running ? `<button class="btn" data-action="timer-pause">⏸ 暫停</button>` : `<button class="btn btn-primary" data-action="timer-resume">▶ 繼續</button>`}
      <button class="btn btn-danger" data-action="timer-stop">■ 結束並記錄</button>`;

  const list = week.sort((a, b) => `${b.date}${b.start || ""}`.localeCompare(`${a.date}${a.start || ""}`)).map(s => {
    const c = courseById(s.course);
    return `
      <li>
        <span class="course-tag" style="--c:${c ? c.color : "var(--muted)"}">${esc(c ? c.name : s.course)}</span>
        <span class="sess-date">${mdDow(s.date)}${s.start ? ` ${esc(s.start)}` : ""}</span>
        <span class="sess-min">${fmtDur(s.minutes)}</span>
        <button class="icon-btn sm" data-action="delete-session" data-id="${esc(s.id)}" aria-label="刪除這筆紀錄" title="刪除">✕</button>
      </li>`;
  }).join("");

  return `
    <section class="panel timer-panel">
      <div class="timer-grid">
        <div class="timer-left ${running ? "running" : ""} ${paused ? "paused" : ""}">
          <h2>讀書計時</h2>
          <div class="timer-display" id="timerDisplay" aria-live="off">${fmtClock(timerElapsedMs())}</div>
          <div class="timer-controls">${controls}</div>
          <button class="text-link link-btn" data-action="new-session">＋ 補登讀書時間</button>
        </div>
        <div class="timer-right">
          <div class="week-sum">
            <div>
              <div class="eyebrow">${isThisWeek ? "本週" : `${md(ws)} – ${md(we)}`}${wn ? ` · 第 ${wn} 週` : ""}讀書時間</div>
              <div class="week-total">${fmtDur(total)}</div>
              <div class="week-compare">${esc(compare)}</div>
            </div>
            <div class="week-nav">
              <button class="icon-btn" data-action="timer-week-prev" aria-label="上一週">‹</button>
              <button class="btn btn-sm" data-action="timer-week-today" ${isThisWeek ? "disabled" : ""}>本週</button>
              <button class="icon-btn" data-action="timer-week-next" aria-label="下一週">›</button>
            </div>
          </div>
          ${dayChart}
          ${courseBars}
        </div>
      </div>
      ${week.length ? `
        <details class="sess-details">
          <summary>${isThisWeek ? "本週" : "這週"}紀錄（${week.length} 筆）</summary>
          <ul class="sess-list">${list}</ul>
        </details>` : ""}
    </section>`;
}

function openSessionDialog() {
  const dlg = document.getElementById("sessionDialog");
  const form = dlg.querySelector("form");
  form.reset();
  form.querySelector(".form-error").textContent = "";
  form.course.innerHTML = courseOptions(ui.progressCourse !== "all" ? ui.progressCourse : (local.settings.lastTimerCourse || ""), { allowEmpty: false });
  form.date.value = todayStr();
  dlg.showModal();
  form.hours.focus();
}

function saveSession(form) {
  const err = form.querySelector(".form-error");
  const minutes = (Number(form.hours.value) || 0) * 60 + (Number(form.minutes.value) || 0);
  if (!form.course.value || !form.date.value) { err.textContent = "請選擇科目和日期。"; return; }
  if (minutes < 1 || minutes > 24 * 60) { err.textContent = "請填寫 1 分鐘到 24 小時之間的時間。"; return; }
  upsertItem("sessions", [], { id: uid("s"), course: form.course.value, date: form.date.value, start: "", minutes });
  document.getElementById("sessionDialog").close();
  ui.timerWeek = mondayOf(parseDate(form.date.value));
  toast(`已補登 ${fmtDur(minutes)}`);
  render();
}

/* ===================== Progress ===================== */

function renderProgress() {
  const sem = semesterById(ui.progressSemester) ? ui.progressSemester : currentSemesterId();
  const semCourses = coursesOf(sem).filter(c => !c.archived || allProgress().some(e => e.course === c.id));
  const inSem = e => {
    const c = resolveCourse(e);
    return c ? itemSemester(c) === sem : sem === currentSemesterId();
  };
  const entries = allProgress().filter(inSem).sort((a, b) => b.date.localeCompare(a.date) || String(b.id).localeCompare(String(a.id)));
  if (ui.progressCourse !== "all" && !semCourses.some(c => c.id === ui.progressCourse)) ui.progressCourse = "all";
  const filter = ui.progressCourse;
  const semList = semesters();
  const semPicker = semList.length > 1 ? `
    <div class="chips sem-chips" role="group" aria-label="學期">
      ${semList.map(x => `<button class="chip" data-action="progress-semester" data-sem="${esc(x.id)}" aria-pressed="${x.id === sem}">${esc(x.id)}${x.id === currentSemesterId() ? "（本學期）" : ""}</button>`).join("")}
    </div>` : "";
  const byCourse = filter === "all" ? entries : entries.filter(e => resolveCourse(e)?.id === filter);
  const shown = ui.progressRead === "todo" ? byCourse.filter(e => !e.reviewed)
    : ui.progressRead === "done" ? byCourse.filter(e => e.reviewed)
    : byCourse;

  const countFor = id => entries.filter(e => resolveCourse(e)?.id === id).length;
  const readFor = id => entries.filter(e => resolveCourse(e)?.id === id && e.reviewed).length;
  const readChip = (key, label, n) =>
    `<button class="chip" data-action="progress-read" data-read="${key}" aria-pressed="${ui.progressRead === key}">${label} <span class="count">${n}</span></button>`;
  const readChips = `
    <div class="chips" role="group" aria-label="依讀完了沒篩選">
      ${readChip("all", "全部", byCourse.length)}
      ${readChip("todo", "還沒讀完", byCourse.filter(e => !e.reviewed).length)}
      ${readChip("done", "已讀完", byCourse.filter(e => e.reviewed).length)}
    </div>`;
  const chips = `
    <div class="chips" role="group" aria-label="篩選科目">
      <button class="chip" data-action="progress-filter" data-course="all" aria-pressed="${filter === "all"}">全部 <span class="count">${entries.length}</span></button>
      ${semCourses.map(c => `
        <button class="chip" style="--c:${c.color}" data-action="progress-filter" data-course="${esc(c.id)}" aria-pressed="${filter === c.id}">
          <span class="dot"></span>${esc(c.name)} <span class="count">${countFor(c.id)}</span>
        </button>`).join("")}
    </div>`;

  const overview = filter === "all" ? `
    <div class="course-grid">
      ${semCourses.map(c => {
        const latest = entries.find(e => resolveCourse(e)?.id === c.id);
        return `
          <button class="course-card" style="--c:${c.color}" data-action="progress-filter" data-course="${esc(c.id)}">
            <h3>${esc(c.name)}</h3>
            <span class="latest">${latest ? esc(latest.title || latest.content.split("\n")[0]) : "還沒有紀錄"}</span>
            <span class="meta">${latest ? `最近：${mdDow(latest.date)} · 已讀完 ${readFor(c.id)} / ${countFor(c.id)}` : "—"}</span>
            ${latest ? `<span class="read-meter" aria-hidden="true"><span style="width:${(readFor(c.id) / countFor(c.id)) * 100}%"></span></span>` : ""}
          </button>`;
      }).join("")}
    </div>` : "";

  // group by week
  const groups = [];
  for (const e of shown) {
    const ws = fmtDate(mondayOf(parseDate(e.date)));
    let g = groups.find(x => x.ws === ws);
    if (!g) { g = { ws, items: [] }; groups.push(g); }
    g.items.push(e);
  }

  const emptyText = ui.progressRead === "todo" ? "全部都讀完了 🎉" : ui.progressRead === "done" ? "還沒有標記讀完的紀錄。" : null;
  const list = groups.length ? groups.map(g => {
    const ws = parseDate(g.ws);
    const wn = weekNo(ws);
    const readN = g.items.filter(e => e.reviewed).length;
    const allRead = readN === g.items.length;
    return `
      <section class="week-group">
        <h2>${wn ? `第 ${wn} 週` : `${md(ws)} 那週`}<small>${md(ws)} – ${md(addDays(ws, 6))}</small>
          <span class="week-read ${allRead ? "all" : ""}">${allRead ? "✓ 這週都讀完了" : `已讀完 ${readN} / ${g.items.length}`}</span>
          <button class="btn btn-sm" data-action="week-reviewed" data-ws="${g.ws}" data-ids="${esc(g.items.map(e => e.id).join(","))}">${allRead ? "整週改回未讀" : "整週標記讀完"}</button>
        </h2>
        <div class="entry-list">
          ${g.items.map(e => {
            const c = resolveCourse(e);
            return `
              <article class="entry ${e.reviewed ? "reviewed" : ""}" style="--c:${c ? c.color : "var(--muted)"}">
                <div class="entry-head">
                  ${courseTag(e)}
                  ${e.title ? `<h3>${esc(e.title)}</h3>` : ""}
                  <span class="entry-date">${mdDow(e.date)}</span>
                  <span class="spacer"></span>
                  <button class="btn btn-sm read-toggle" data-action="toggle-reviewed" data-id="${esc(e.id)}" aria-pressed="${!!e.reviewed}"
                    title="${e.reviewed ? `${e.reviewedAt ? `${mdDow(e.reviewedAt)} ` : ""}標記讀完；再按一次改回未讀` : "這週的內容讀完了就按這裡"}">
                    ${e.reviewed ? "✓ 已讀完" : "○ 還沒讀完"}
                  </button>
                  <button class="btn btn-sm" data-action="edit-progress" data-id="${esc(e.id)}">編輯</button>
                </div>
                <p class="entry-content">${esc(e.content)}</p>
                ${e.next ? `<p class="entry-next"><strong>下次接續</strong>${esc(e.next)}</p>` : ""}
              </article>`;
          }).join("")}
        </div>
      </section>`;
  }).join("") : `
    <div class="empty">
      <p>${emptyText || (filter === "all" ? "還沒有上課紀錄。" : "這科還沒有上課紀錄。")}</p>
      <button class="btn btn-primary" data-action="new-progress">＋ 新增第一筆</button>
    </div>`;

  app.innerHTML = `
    ${notice()}
    <div class="page-head">
      <div>
        <h1 class="display">讀書進度</h1>
        <p class="subtitle">每週上課教了什麼，一科一科記下來。</p>
      </div>
      <div class="btn-row">
        <button class="btn" data-action="new-progress-ai">✨ Gemini 記進度</button>
        <button class="btn btn-primary" data-action="new-progress">＋ 新增上課紀錄</button>
      </div>
    </div>
    ${renderTimerPanel()}
    ${semPicker}
    <div class="tip">
      <span class="tip-icon" aria-hidden="true">💬</span>
      <p>不想自己打字？點上方「✨ Gemini 記進度」，上傳講義照片或貼上課筆記，Gemini 會自動整理好欄位讓你確認後儲存。</p>
    </div>
    ${overview}
    <div class="toolbar">${chips}</div>
    <div class="toolbar">${readChips}</div>
    ${list}
  `;
}

function openProgressDialog(id = "", { openAi = false } = {}) {
  const dlg = document.getElementById("progressDialog");
  const form = dlg.querySelector("form");
  form.reset();
  form.querySelector(".form-error").textContent = "";
  const aiBox = dlg.querySelector("#geminiProgressBox");
  if (aiBox) {
    aiBox.open = !!openAi && !id;
    aiBox.hidden = !!id;
  }
  const photoInput = dlg.querySelector("#ai-photos");
  if (photoInput) photoInput.value = "";
  const photoInfo = dlg.querySelector("#aiPhotoInfo");
  if (photoInfo) photoInfo.textContent = "尚未選擇照片";
  const aiNotes = dlg.querySelector("#ai-notes");
  if (aiNotes) aiNotes.value = "";
  const aiStatus = dlg.querySelector("#aiStatus");
  if (aiStatus) { aiStatus.textContent = ""; aiStatus.classList.remove("error"); }
  const e = id ? allProgress().find(x => x.id === id) : null;
  const preset = ui.progressCourse !== "all" ? ui.progressCourse : "";

  form.course.innerHTML = courseOptions(e ? (resolveCourse(e)?.id || "") : preset, { allowEmpty: false });
  form.id.value = e?.id || "";
  form.date.value = e?.date || todayStr();
  form.title.value = e?.title || "";
  form.content.value = e?.content || "";
  form.next.value = e?.next || "";

  dlg.querySelector("#progressDialogTitle").textContent = e ? "編輯上課紀錄" : "新增上課紀錄";
  dlg.querySelector('[data-action="delete-progress"]').hidden = !e;
  dlg.showModal();
  (e ? form.content : form.title).focus();
}

function saveProgress(form) {
  const err = form.querySelector(".form-error");
  const content = form.content.value.trim();
  if (!form.course.value || !form.date.value || !content) { err.textContent = "請選擇科目、日期，並填寫上課內容。"; return; }
  const item = {
    id: form.id.value || uid("p"),
    course: form.course.value,
    date: form.date.value,
    title: form.title.value.trim(),
    content,
    next: form.next.value.trim()
  };
  upsertItem("progress", data.progress, item);
  document.getElementById("progressDialog").close();
  toast(form.id.value ? "紀錄已更新" : "已新增上課紀錄");
  render();
}

/* ===================== Exams ===================== */

function daysUntil(date) { return Math.round((parseDate(date) - parseDate(todayStr())) / 86400000); }

/** 今天以後的考試：自己新增的（類型＝考試）＋ NTU COOL 行事曆上的考試 */
function upcomingExams() {
  const today = todayStr();
  const mine = allEvents()
    .filter(e => e.kind === "exam" && e.date)
    .map(e => ({ id: e.id, title: e.title, course: e.course, date: e.date, start: e.start, source: "local" }));
  const cool = coolEventItems()
    .filter(e => e.kind === "exam")
    .map(e => ({ id: e.id, title: e.title, courseName: e.courseName, date: e.date, start: e.start, url: e.url, source: "cool" }));
  const gcal = gcalEventItems()
    .filter(e => e.kind === "exam")
    .map(e => ({ id: e.id, title: e.title, date: e.date, start: e.start, url: e.url, source: "gcal" }));
  return [...mine, ...cool, ...gcal]
    .filter(e => e.date >= today)
    .sort((a, b) => `${a.date}${a.start || ""}`.localeCompare(`${b.date}${b.start || ""}`));
}

function examCard(ex) {
  const d = daysUntil(ex.date);
  const c = resolveCourse(ex);
  const urgent = d <= 7 ? "urgent" : "";
  return `
    <button class="exam-card ${urgent}" style="--c:${c ? c.color : "var(--wine)"}"
      data-action="${ex.source === "cool" ? "open-cool-event" : ex.source === "gcal" ? "open-gcal-event" : "edit-event"}" data-id="${esc(ex.id)}" data-date="${ex.date}">
      <span class="exam-days">${d === 0 ? "<strong>今天</strong>" : `<strong>${d}</strong><small>天</small>`}</span>
      <span class="exam-info">
        <span class="exam-title">${esc(ex.title)}</span>
        <span class="exam-meta">${courseTag(ex)}<span>${mdDow(ex.date)}${ex.start ? ` ${esc(ex.start)}` : ""}</span></span>
      </span>
    </button>`;
}

function examSection(limit = 6) {
  const exams = upcomingExams().slice(0, limit);
  return `
    <section class="exam-section">
      <div class="section-head">
        <h2>考試倒數</h2>
        <button class="btn btn-sm" data-action="new-exam">＋ 新增考試</button>
      </div>
      ${exams.length
        ? `<div class="exam-grid">${exams.map(examCard).join("")}</div>`
        : `<p class="hint">還沒有考試。NTU COOL 行事曆上的考試會自動出現，也可以自己新增。</p>`}
    </section>`;
}

/* ===================== Homework ===================== */

function dueInfo(a) {
  if (!a.due) return { cls: "", date: "沒有截止日", left: "" };
  const hasTime = a.due.length > 10;
  const dueAt = hasTime ? new Date(a.due) : new Date(`${a.due}T23:59:59`);
  const now = new Date();
  const ms = dueAt - now;
  const days = Math.floor((parseDate(a.due.slice(0, 10)) - parseDate(todayStr())) / 86400000);
  let left;
  if (ms < 0) left = days < 0 ? `逾期 ${-days} 天` : "已過截止時間";
  else if (days === 0) left = ms < 3600000 ? `剩 ${Math.max(1, Math.round(ms / 60000))} 分鐘` : `今天 · 剩 ${Math.round(ms / 3600000)} 小時`;
  else if (days === 1) left = "明天";
  else left = `還有 ${days} 天`;
  const cls = a.done ? "" : ms < 0 ? "late" : days <= 2 ? "soon" : "";
  return { cls, date: `${mdDow(a.due.slice(0, 10))}${hasTime ? ` ${a.due.slice(11, 16)}` : ""}`, left, ms };
}

function renderHomework() {
  let list = allAssignments();
  if (ui.hwCourse !== "all") list = list.filter(a => resolveCourse(a)?.id === ui.hwCourse);

  const todo = list.filter(a => !a.done && !a.ignored);
  const done = list.filter(a => a.done);
  const ignored = list.filter(a => a.ignored && !a.done);
  const batch = ui.hwSelected;
  const byDue = (a, b) => (a.due || "9999").localeCompare(b.due || "9999");
  const nowMs = Date.now();
  const weekLater = nowMs + 7 * 86400000;
  const dueMs = a => (a.due ? new Date(a.due.length > 10 ? a.due : `${a.due}T23:59:59`).getTime() : null);

  const groups = [];
  if (ui.hwFilter === "todo" || ui.hwFilter === "all") {
    const sorted = [...todo].sort(byDue);
    groups.push({ key: "overdue", title: "已逾期", items: sorted.filter(a => a.due && dueMs(a) < nowMs) });
    groups.push({ key: "week", title: "7 天內到期", items: sorted.filter(a => a.due && dueMs(a) >= nowMs && dueMs(a) <= weekLater) });
    groups.push({ key: "later", title: "之後", items: sorted.filter(a => a.due && dueMs(a) > weekLater) });
    groups.push({ key: "nodue", title: "沒有截止日", items: sorted.filter(a => !a.due) });
  }
  if (ui.hwFilter === "done" || ui.hwFilter === "all") {
    groups.push({ key: "done", title: "已完成", items: [...done].sort((a, b) => byDue(b, a)) });
  }
  if (ui.hwFilter === "ignored" || ui.hwFilter === "all") {
    groups.push({ key: "ignored", title: "已忽略", items: [...ignored].sort((a, b) => byDue(b, a)) });
  }
  ui.hwGroups = Object.fromEntries(groups.map(g => [g.key, g.items.map(a => a.id)]));

  const item = a => {
    const info = dueInfo(a);
    const url = safeUrl(a.url);
    const isCool = a.source === "cool";
    const selected = batch?.has(a.id);
    const lead = batch
      ? `<input class="hw-select" type="checkbox" data-id="${esc(a.id)}" ${selected ? "checked" : ""} aria-label="選取 ${esc(a.title)}" />`
      : `<button class="hw-check" data-action="toggle-homework" data-id="${esc(a.id)}" aria-pressed="${!!a.done}" aria-label="${a.done ? "標記為未完成" : "標記為完成"}">✓</button>`;
    return `
      <li class="hw-item ${a.done ? "done" : ""} ${a.ignored && !a.done ? "ignored" : ""} ${selected ? "selected" : ""}">
        ${lead}
        <div class="hw-main">
          <div class="hw-title">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(a.title)} ↗</a>` : esc(a.title)}</div>
          <div class="hw-meta">
            ${courseTag(a)}
            ${isCool ? `<span class="badge">NTU COOL</span>` : ""}
            ${isCool && a.submitted ? `<span>已繳交</span>` : ""}
            ${a.ignored && !a.done ? `<span class="badge">已忽略</span>` : ""}
          </div>
          ${a.note ? `<p class="hw-note">${esc(a.note)}</p>` : ""}
        </div>
        <div class="hw-due ${info.cls}">
          <strong>${esc(info.date)}</strong>
          <span class="left">${esc(info.left)}</span>
          ${batch ? "" : `<div class="hw-actions">
            ${!a.done ? `<button class="btn btn-sm btn-quiet" data-action="hw-ignore" data-id="${esc(a.id)}">${a.ignored ? "取消忽略" : "忽略"}</button>` : ""}
            <button class="btn btn-sm" data-action="edit-homework" data-id="${esc(a.id)}">${isCool ? "備註" : "編輯"}</button>
          </div>`}
        </div>
      </li>`;
  };

  const shownGroups = groups.filter(g => g.items.length);
  const body = shownGroups.length ? shownGroups.map(g => `
      <section class="hw-group ${g.key}">
        <h2>${esc(g.title)} <span class="count">${g.items.length}</span>
          ${batch ? `<button class="btn btn-sm" data-action="hw-select-group" data-group="${g.key}">${g.items.every(a => batch.has(a.id)) ? "取消全選" : "全選"}</button>` : ""}
        </h2>
        <ul class="hw-list">${g.items.map(item).join("")}</ul>
      </section>`).join("") : `
      <div class="empty">
        <p>${ui.hwFilter === "done" ? "還沒有完成的作業。" : ui.hwFilter === "ignored" ? "沒有忽略的作業。" : "目前沒有待交的作業 🎉"}</p>
        <button class="btn btn-primary" data-action="new-homework">＋ 新增作業</button>
      </div>`;

  const synced = data.cool.syncedAt ? new Date(data.cool.syncedAt) : null;
  const syncText = synced
    ? `NTU COOL 上次同步：${synced.getFullYear()}/${md(synced)} ${pad(synced.getHours())}:${pad(synced.getMinutes())}`
    : "NTU COOL 尚未同步（設定好行事曆訂閱連結後每天自動同步）";

  const filterBtn = (key, label, n) =>
    `<button class="chip" data-action="hw-filter" data-filter="${key}" aria-pressed="${ui.hwFilter === key}">${label}${n != null ? ` <span class="count">${n}</span>` : ""}</button>`;

  app.innerHTML = `
    ${notice()}
    <div class="page-head">
      <div>
        <h1 class="display">作業</h1>
        <p class="subtitle sync-line">${esc(syncText)}</p>
      </div>
      <button class="btn btn-primary" data-action="new-homework">＋ 新增作業</button>
    </div>
    ${examSection()}
    <div class="toolbar">
      <div class="chips" role="group" aria-label="篩選">
        ${filterBtn("todo", "未完成", todo.length)}
        ${filterBtn("done", "已完成", done.length)}
        ${filterBtn("ignored", "已忽略", ignored.length)}
        ${filterBtn("all", "全部")}
      </div>
      <button class="btn btn-sm ${batch ? "btn-primary" : ""}" data-action="hw-batch-toggle">${batch ? "結束批次選取" : "批次選取"}</button>
      <span class="spacer"></span>
      <span class="filter-group">
        <label class="muted" for="hwCourse">科目</label>
        <select id="hwCourse" class="input" data-change="hw-course">
          <option value="all">全部科目</option>
          ${courseOptions(ui.hwCourse, { allowEmpty: false })}
        </select>
      </span>
    </div>
    ${body}
    ${batch ? `
      <div class="batch-bar" role="region" aria-label="批次操作">
        <span class="batch-count">已選 <strong>${batch.size}</strong> 項</span>
        <button class="btn btn-sm btn-primary" data-action="hw-batch" data-op="done" ${batch.size ? "" : "disabled"}>✓ 標記完成</button>
        <button class="btn btn-sm" data-action="hw-batch" data-op="ignore" ${batch.size ? "" : "disabled"}>忽略</button>
        <button class="btn btn-sm" data-action="hw-batch" data-op="reset" ${batch.size ? "" : "disabled"}>改回未完成</button>
        <button class="btn btn-sm btn-quiet" data-action="hw-batch-toggle">取消</button>
      </div>` : ""}
  `;
}

/** 批次改作業狀態：done 完成、ignore 忽略、reset 改回未完成 */
function applyHomeworkBatch(ids, op) {
  const state = op === "done" ? { done: true, ignored: false } : op === "ignore" ? { done: false, ignored: true } : { done: false, ignored: false };
  const base = assignmentBase();
  withBatch(() => ids.forEach(id => upsertItem("assignments", base, { id, ...state })));
  const label = op === "done" ? "標記完成" : op === "ignore" ? "忽略" : "改回未完成";
  toast(`已${label} ${ids.length} 項`);
}

function openHomeworkDialog(id = "") {
  const dlg = document.getElementById("homeworkDialog");
  const form = dlg.querySelector("form");
  form.reset();
  form.querySelector(".form-error").textContent = "";
  const a = id ? allAssignments().find(x => x.id === id) : null;
  const isCool = a?.source === "cool";

  form.course.innerHTML = courseOptions(a ? (resolveCourse(a)?.id || "") : (ui.hwCourse !== "all" ? ui.hwCourse : ""));
  form.id.value = a?.id || "";
  form.title.value = a?.title || "";
  form.dueDate.value = a?.due ? a.due.slice(0, 10) : "";
  form.dueTime.value = a?.due && a.due.length > 10 ? a.due.slice(11, 16) : (a ? "" : "23:59");
  form.url.value = a?.url || "";
  form.note.value = a?.note || "";

  // NTU COOL 的作業只能加備註，其他欄位以 COOL 為準
  for (const name of ["title", "course", "dueDate", "dueTime", "url"]) form[name].disabled = isCool;

  dlg.querySelector("#homeworkDialogTitle").textContent = isCool ? "NTU COOL 作業" : a ? "編輯作業" : "新增作業";
  dlg.querySelector('[data-action="delete-homework"]').hidden = !a || isCool;
  const doneBtn = dlg.querySelector('[data-action="dialog-toggle-done"]');
  doneBtn.hidden = !a;
  doneBtn.textContent = a?.done ? "↺ 改回未完成" : "✓ 已完成";
  delete form.dataset.toggleDone;
  const ignoreBtn = dlg.querySelector('[data-action="dialog-toggle-ignore"]');
  ignoreBtn.hidden = !a || a.done;
  ignoreBtn.textContent = a?.ignored ? "取消忽略" : "忽略";
  delete form.dataset.toggleIgnore;
  dlg.showModal();
  (isCool ? form.note : form.title).focus();
}

function saveHomework(form) {
  const err = form.querySelector(".form-error");
  const existing = form.id.value ? allAssignments().find(x => x.id === form.id.value) : null;
  const toggleDone = form.dataset.toggleDone === "1";
  delete form.dataset.toggleDone;
  const done = toggleDone ? !existing?.done : (existing?.done || false);
  const toggleIgnore = form.dataset.toggleIgnore === "1";
  delete form.dataset.toggleIgnore;
  const ignored = done ? false : toggleIgnore ? !existing?.ignored : (existing?.ignored || false);

  if (existing?.source === "cool") {
    upsertItem("assignments", assignmentBase(), { id: existing.id, note: form.note.value.trim(), done, ignored });
  } else {
    const title = form.title.value.trim();
    if (!title) { err.textContent = "請填寫作業名稱。"; return; }
    const date = form.dueDate.value;
    const time = form.dueTime.value;
    upsertItem("assignments", assignmentBase(), {
      id: existing?.id || uid("hw"),
      source: "manual",
      title,
      course: form.course.value || "",
      due: date ? (time ? `${date}T${time}` : date) : "",
      url: form.url.value.trim(),
      note: form.note.value.trim(),
      done,
      ignored
    });
  }
  document.getElementById("homeworkDialog").close();
  toast(toggleDone ? (done ? "完成！" : "已改回未完成") : toggleIgnore ? (ignored ? "已忽略" : "已取消忽略") : existing ? "作業已更新" : "已新增作業");
  render();
}

/* ===================== Gemini AI 助手（僅存本機） ===================== */

const GEMINI_CFG_KEY = "study-planner-gemini";

function loadGeminiCfg() {
  const cfg = loadJSON(GEMINI_CFG_KEY) || {};
  return {
    apiKey: String(cfg.apiKey || "").trim(),
    model: cfg.model || "gemini-2.5-flash"
  };
}

function renderGeminiSettings() {
  const dlg = document.getElementById("settingsDialog");
  if (!dlg) return;
  const cfg = loadGeminiCfg();
  const keyInput = dlg.querySelector("#s-gemini-key");
  const modelSelect = dlg.querySelector("#s-gemini-model");
  const statusEl = dlg.querySelector("#geminiKeyStatus");
  const clearBtn = dlg.querySelector("#clearGeminiKeyBtn");
  if (keyInput) keyInput.value = "";
  if (modelSelect) modelSelect.value = cfg.model;
  if (statusEl) {
    statusEl.textContent = cfg.apiKey
      ? `已設定 API Key（尾碼 …${cfg.apiKey.slice(-4)}），目前模型：${cfg.model}`
      : "尚未設定 Gemini API Key。";
  }
  if (clearBtn) clearBtn.hidden = !cfg.apiKey;
}

function saveGeminiSettings(form) {
  const cur = loadGeminiCfg();
  const inputKey = form.geminiApiKey.value.trim();
  const apiKey = inputKey || cur.apiKey;
  const model = form.geminiModel.value || "gemini-2.5-flash";
  if (!apiKey) { toast("請輸入 Gemini API Key"); return; }
  localStorage.setItem(GEMINI_CFG_KEY, JSON.stringify({ apiKey, model }));
  renderGeminiSettings();
  toast("已儲存 Gemini 設定（只存在這台裝置）");
}

function clearGeminiSettings() {
  localStorage.removeItem(GEMINI_CFG_KEY);
  renderGeminiSettings();
  toast("已清除本機 Gemini API Key");
}

function resizeImageToBase64(file, maxDim = 1600) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("讀取照片失敗"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("無法解析圖片格式"));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
        resolve({ mimeType: "image/jpeg", data: dataUrl.split(",")[1] });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function parseProgressWithGemini(form) {
  const statusEl = form.querySelector("#aiStatus");
  const btn = form.querySelector("#aiParseBtn");
  const setStatus = (msg, isErr = false) => {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.classList.toggle("error", isErr);
  };

  const cfg = loadGeminiCfg();
  if (!cfg.apiKey) {
    setStatus("請先點右方「設定 API Key」填入你的 Gemini API Key。", true);
    return;
  }

  const files = [...(form.querySelector("#ai-photos")?.files || [])].slice(0, 4);
  const notes = (form.querySelector("#ai-notes")?.value || "").trim();
  if (!files.length && !notes) {
    setStatus("請先選擇講義照片，或輸入一些上課筆記文字。", true);
    return;
  }

  btn.disabled = true;
  setStatus(files.length ? `正在處理 ${files.length} 張照片並請 Gemini 整理…` : "正在請 Gemini 整理上課紀錄…");

  try {
    const courses = activeCourses().map(c => ({ id: c.id, name: c.name, aliases: c.aliases || [] }));
    const prompt = [
      "你是讀書手帳的助理。請根據使用者提供的講義照片與文字筆記，整理出一筆「上課進度紀錄」JSON。",
      `今天日期：${todayStr()}`,
      `目前可選的科目清單：${JSON.stringify(courses)}`,
      "嚴格規則：",
      "1. 只整理使用者提供的照片或文字中確實出現的內容，絕對不要自行腦補沒上過的範圍。",
      '2. course 必須填寫上方科目清單中最符合的 id（若完全無法判斷，填空字串 ""）。',
      '3. date 格式為 YYYY-MM-DD（若內容未提到日期，使用今天日期）。',
      '4. title 為簡潔的主題或章節（例如「Ch.6 熵」）。',
      '5. content 以條列或簡潔繁體中文整理重點，多行請用 \\n 換行。',
      '6. next 為下次要接續或待釐清的地方（若未提及則填空字串 ""）。',
      '請只回傳 JSON 物件，欄位為：{"course":"...","date":"YYYY-MM-DD","title":"...","content":"...","next":"..."}'
    ].join("\n");

    const parts = [{ text: prompt }];
    if (notes) parts.push({ text: `使用者筆記：\n${notes}` });
    for (const f of files) {
      const img = await resizeImageToBase64(f);
      parts.push({ inline_data: { mime_type: img.mimeType, data: img.data } });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
      })
    });

    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).error?.message || ""; } catch { /* ignore */ }
      throw new Error(res.status === 400 || res.status === 403 ? `API Key 無效或無權限${detail ? `（${detail}）` : ""}` : `Gemini API 回應 ${res.status}${detail ? `（${detail}）` : ""}`);
    }

    const json = await res.json();
    const rawText = json.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
    const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const parsed = JSON.parse(cleaned);

    if (parsed.course && [...form.course.options].some(o => o.value === parsed.course)) {
      form.course.value = parsed.course;
    }
    if (parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date)) {
      form.date.value = parsed.date;
    }
    if (typeof parsed.title === "string") form.title.value = parsed.title.trim();
    if (typeof parsed.content === "string") form.content.value = parsed.content.trim();
    if (typeof parsed.next === "string") form.next.value = parsed.next.trim();

    setStatus("整理完成！請檢查下方欄位，確認無誤後按「儲存」。");
    toast("Gemini 已填入表單");
    form.content.focus();
  } catch (err) {
    setStatus(`整理失敗：${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

/* ===================== Settings ===================== */

function localCounts() {
  return COLLECTIONS.map(k => local[k].added.length + Object.keys(local[k].patch).length + local[k].removed.length);
}

function renderSyncSettings() {
  const dlg = document.getElementById("settingsDialog");
  const on = syncEnabled();
  dlg.querySelector("#syncSetup").hidden = on;
  dlg.querySelector("#syncConnected").hidden = !on;
  dlg.querySelector('[data-action="clear-local"]').hidden = on;
  if (on) dlg.querySelector("#syncRepoName").textContent = `${sync.cfg.owner}/${sync.cfg.repo}`;
  else if (!dlg.querySelector("#s-repo").value) dlg.querySelector("#s-repo").value = guessRepo();
  setSyncStatus(sync.status, sync.message);
}

function fillSemesterSettings(form, semId = currentSemesterId()) {
  form.currentSemester.innerHTML = semesters()
    .map(x => `<option value="${esc(x.id)}" ${x.id === semId ? "selected" : ""}>${esc(x.id)}</option>`).join("");
  form.semesterStart.value = semesterById(semId)?.start || "";
  const sum = coursesOf(semId).filter(c => !c.archived);
  const credits = sum.reduce((n, c) => n + (Number(c.credits) || 0), 0);
  form.querySelector("#semesterSummary").textContent = `${semId}：${sum.length} 門課${credits ? `、共 ${credits} 學分` : ""}`;
  form.querySelector("#newSemester").hidden = true;
}

function saveSemesterSettings(form) {
  const list = semesters().map(x => ({ ...x }));
  const target = list.find(x => x.id === form.currentSemester.value);
  if (target && form.semesterStart.value) target.start = form.semesterStart.value;
  local.settings.semesters = list;
  local.settings.currentSemester = form.currentSemester.value;
  local.settings.semesterStart = list[0].start;
}

function openNewSemester(form) {
  const box = form.querySelector("#newSemester");
  box.hidden = !box.hidden;
  if (box.hidden) return;
  const cur = currentSemesterId();
  const m = cur.match(/^(\d+)-([12])$/);
  form.newSemName.value = m ? (m[2] === "1" ? `${m[1]}-2` : `${Number(m[1]) + 1}-1`) : "";
  form.newSemStart.value = "";
  form.querySelector("#carryList").innerHTML = activeCourses().map(c => `
    <label class="check"><input type="checkbox" name="carry" value="${esc(c.id)}" /><span class="course-tag" style="--c:${c.color}">${esc(c.name)}</span></label>`).join("")
    || `<p class="hint">目前學期沒有科目。</p>`;
  form.newSemName.focus();
}

function createSemester(form) {
  const id = form.newSemName.value.trim();
  const start = form.newSemStart.value;
  if (!id || !start) { toast("請填寫學期名稱和第 1 週的星期一"); return; }
  if (semesterById(id)) { toast("已經有這個學期了"); return; }
  const carry = [...form.querySelectorAll('input[name="carry"]:checked')].map(x => courseById(x.value)).filter(Boolean);
  withBatch(() => {
    local.settings.semesters = [...semesters(), { id, start }];
    local.settings.currentSemester = id;
    for (const c of carry) {
      upsertItem("courses", data.courses, {
        id: uid("c"), name: c.name, color: c.color, credits: c.credits ?? null,
        aliases: c.aliases || [], semester: id, archived: false
      });
    }
  });
  ui.progressSemester = id;
  ui.progressCourse = "all";
  fillSemesterSettings(form, id);
  toast(`已切換到 ${id}${carry.length ? `，延用 ${carry.length} 門課` : ""}`);
  render();
}

/* ----- 科目管理 ----- */

let courseDraft = null; // { sem, rows: [...], deleted: Set }

function courseHasRecords(id) {
  return allProgress().some(x => x.course === id)
    || allAssignments().some(x => x.course === id)
    || allEvents().some(x => x.course === id)
    || allSessions().some(x => x.course === id);
}

function openCourseManager(sem = currentSemesterId()) {
  courseDraft = {
    sem,
    rows: allCourses().map(c => ({ ...c, aliases: (c.aliases || []).join(", ") })),
    deleted: new Set()
  };
  const dlg = document.getElementById("courseDialog");
  dlg.querySelector(".form-error").textContent = "";
  renderCourseRows();
  if (!dlg.open) dlg.showModal();
}

function renderCourseRows() {
  const dlg = document.getElementById("courseDialog");
  const { sem, rows } = courseDraft;
  dlg.querySelector('[name="semester"]').innerHTML = semesters()
    .map(x => `<option value="${esc(x.id)}" ${x.id === sem ? "selected" : ""}>${esc(x.id)}${x.id === currentSemesterId() ? "（本學期）" : ""}</option>`).join("");
  const list = rows.filter(r => itemSemester(r) === sem);
  const credits = list.filter(r => !r.archived).reduce((n, r) => n + (Number(r.credits) || 0), 0);
  dlg.querySelector("#creditSum").textContent = `${list.filter(r => !r.archived).length} 門課 · ${credits} 學分`;
  dlg.querySelector("#courseRows").innerHTML = list.length ? list.map(r => `
    <div class="course-row ${r.archived ? "archived" : ""}" data-id="${esc(r.id)}">
      <input class="color-input" type="color" value="${esc(r.color || "#2f5d50")}" data-field="color" aria-label="顏色" />
      <input class="input" data-field="name" value="${esc(r.name || "")}" placeholder="科目名稱" aria-label="科目名稱" />
      <input class="input credits" type="number" min="0" max="20" step="1" inputmode="numeric" data-field="credits" value="${r.credits ?? ""}" placeholder="學分" aria-label="學分" />
      <input class="input" data-field="aliases" value="${esc(r.aliases || "")}" placeholder="COOL 課名關鍵字（可省略）" aria-label="NTU COOL 課名關鍵字" />
      <button class="btn btn-sm" type="button" data-action="course-archive" data-id="${esc(r.id)}">${r.archived ? "取消封存" : "封存"}</button>
      <button class="icon-btn sm" type="button" data-action="course-delete" data-id="${esc(r.id)}" aria-label="刪除" title="刪除">✕</button>
    </div>`).join("") : `<p class="hint">這個學期還沒有科目。</p>`;
}

function saveCourses() {
  const err = document.querySelector("#courseDialog .form-error");
  const { rows, deleted } = courseDraft;
  if (rows.some(r => !String(r.name || "").trim())) { err.textContent = "每門課都要有名稱（不要的科目可以刪除或封存）。"; return; }
  const before = new Map(allCourses().map(c => [c.id, c]));
  withBatch(() => {
    for (const id of deleted) removeItem("courses", id);
    for (const r of rows) {
      const item = {
        id: r.id,
        name: String(r.name).trim(),
        color: r.color,
        credits: r.credits === "" || r.credits == null ? null : Number(r.credits),
        aliases: String(r.aliases || "").split(/[,，]/).map(x => x.trim()).filter(Boolean),
        semester: itemSemester(r),
        archived: !!r.archived
      };
      const old = before.get(r.id);
      const same = old && ["name", "color", "credits", "semester", "archived"].every(k => (old[k] ?? null) === (item[k] ?? null) || (k === "semester" && itemSemester(old) === item.semester))
        && JSON.stringify(old.aliases || []) === JSON.stringify(item.aliases);
      if (!same) upsertItem("courses", data.courses, item);
    }
  });
  courseDraft = null;
  document.getElementById("courseDialog").close();
  toast("科目已更新");
  render();
}

function openSettings() {
  const dlg = document.getElementById("settingsDialog");
  const form = dlg.querySelector("form");
  fillSemesterSettings(form);
  renderSyncSettings();
  renderGeminiSettings();
  const [ev, pr, hw] = localCounts();
  dlg.querySelector("#localSummary").textContent =
    ev + pr + hw ? `目前在網頁上做過的變更：行程 ${ev} 項、上課紀錄 ${pr} 項、作業 ${hw} 項。` : "目前沒有在網頁上做過變更。";
  dlg.showModal();
}

function exportLocal() {
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), ...local }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `讀書手帳-本機資料-${todayStr()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

/* ===================== Sidebar ===================== */

const isMobile = () => window.matchMedia("(max-width: 720px)").matches;

function setSidebarCollapsed(collapsed) {
  document.documentElement.classList.toggle("sidebar-collapsed", collapsed);
  try { localStorage.setItem("sidebar-collapsed", collapsed ? "1" : "0"); } catch { /* ignore */ }
  syncSidebarToggle();
}

function syncSidebarToggle() {
  const btn = document.querySelector('[data-action="toggle-sidebar"]');
  const collapsed = !isMobile() && document.documentElement.classList.contains("sidebar-collapsed");
  const label = isMobile() ? "關閉選單" : collapsed ? "展開側邊欄" : "收起側邊欄";
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.setAttribute("aria-label", label);
  btn.title = label;
}

function closeMobileSidebar() { document.documentElement.classList.remove("sidebar-open"); }

window.addEventListener("resize", syncSidebarToggle);
document.addEventListener("keydown", e => { if (e.key === "Escape") closeMobileSidebar(); });
syncSidebarToggle();

/* ===================== Events ===================== */

document.addEventListener("click", e => {
  const t = e.target.closest("[data-action]");
  if (!t) return;
  const action = t.dataset.action;
  const id = t.dataset.id;

  switch (action) {
    case "close-dialog": t.closest("dialog").close(); break;
    case "open-settings": closeMobileSidebar(); openSettings(); break;
    case "toggle-sidebar":
      if (isMobile()) closeMobileSidebar();
      else setSidebarCollapsed(!document.documentElement.classList.contains("sidebar-collapsed"));
      break;
    case "open-sidebar": document.documentElement.classList.add("sidebar-open"); break;
    case "close-sidebar": closeMobileSidebar(); break;

    case "week-prev": ui.weekStart = addDays(ui.weekStart, -7); render(); break;
    case "week-next": ui.weekStart = addDays(ui.weekStart, 7); render(); break;
    case "week-today": ui.weekStart = mondayOf(new Date()); render(); break;
    case "new-event": openEventDialog({ date: fmtDate(new Date()) >= fmtDate(ui.weekStart) && fmtDate(new Date()) <= fmtDate(addDays(ui.weekStart, 6)) ? todayStr() : fmtDate(ui.weekStart) }); break;
    case "new-event-at": {
      if (e.target !== t) break; // 點到行程本身時不新增
      const y = e.clientY - t.getBoundingClientRect().top;
      const m = Math.min((HOUR_END - 1) * 60, HOUR_START * 60 + Math.floor((y / HOUR_PX) * 2) * 30);
      openEventDialog({ date: t.dataset.date, start: fromMin(m), end: fromMin(m + 60) });
      break;
    }
    case "edit-event": openEventDialog({ id, date: t.dataset.date }); break;
    case "delete-event": {
      const form = t.closest("form");
      const ev = allEvents().find(x => x.id === form.id.value);
      if (ev && confirm(`確定刪除「${ev.title}」${ev.date ? "" : "（每週的這個時段都會一起刪除）"}嗎？`)) {
        removeItem("events", ev.id);
        t.closest("dialog").close();
        toast("已刪除行程");
        render();
      }
      break;
    }
    case "goto-homework": location.hash = "#/homework"; break;
    case "goto-progress": ui.progressCourse = t.dataset.course || "all"; location.hash = "#/progress"; break;
    case "new-exam": openEventDialog({ kind: "exam", date: todayStr() }); break;
    case "open-cool-event": {
      const ev = coolEventItems().find(x => x.id === id);
      const url = ev && safeUrl(ev.url);
      if (url) window.open(url, "_blank", "noopener");
      else if (ev) toast(`${ev.title}${ev.courseName ? `（${ev.courseName}）` : ""}・來自 NTU COOL`);
      break;
    }
    case "open-gcal-event": {
      const ev = gcalEventItems().find(x => x.id === id);
      const url = ev && safeUrl(ev.url);
      if (url) window.open(url, "_blank", "noopener");
      else if (ev) toast(`${ev.title}${ev.location ? `（${ev.location}）` : ""}・來自 Google 日曆`);
      break;
    }

    case "connect-sync": connectSync(t.closest("form")); break;
    case "disconnect-sync":
      if (confirm("確定中斷跨裝置同步嗎？這台裝置的資料會保留，但之後的變更不會再同步。")) disconnectSync();
      break;
    case "sync-now": pullSync().then(() => toast(sync.status === "error" ? `同步失敗：${sync.message}` : "已同步")); break;

    case "progress-filter": ui.progressCourse = t.dataset.course; render(); window.scrollTo({ top: 0 }); break;
    case "open-courses": openCourseManager(); break;
    case "toggle-new-semester": openNewSemester(t.closest("form")); break;
    case "create-semester": createSemester(t.closest("form")); break;
    case "course-add-row": {
      const used = new Set(courseDraft.rows.filter(r => itemSemester(r) === courseDraft.sem).map(r => r.color));
      courseDraft.rows.push({ id: uid("c"), name: "", color: COURSE_PALETTE.find(c => !used.has(c)) || COURSE_PALETTE[0], credits: null, aliases: "", semester: courseDraft.sem, archived: false });
      renderCourseRows();
      document.querySelector("#courseRows .course-row:last-child [data-field=name]")?.focus();
      break;
    }
    case "course-archive": {
      const r = courseDraft.rows.find(x => x.id === id);
      if (r) { r.archived = !r.archived; renderCourseRows(); }
      break;
    }
    case "course-delete": {
      const r = courseDraft.rows.find(x => x.id === id);
      if (!r) break;
      if (courseHasRecords(id)) { toast("這科已經有紀錄，刪除會讓紀錄找不到科目。請改用「封存」。"); break; }
      courseDraft.rows = courseDraft.rows.filter(x => x.id !== id);
      courseDraft.deleted.add(id);
      renderCourseRows();
      break;
    }
    case "progress-read": ui.progressRead = t.dataset.read; render(); break;
    case "toggle-reviewed": {
      const e = allProgress().find(x => x.id === id);
      if (e) {
        upsertItem("progress", data.progress, { id, reviewed: !e.reviewed, reviewedAt: e.reviewed ? null : todayStr() });
        toast(e.reviewed ? "已改回未讀" : "讀完了！");
        render();
      }
      break;
    }
    case "week-reviewed": {
      const ids = (t.dataset.ids || "").split(",").filter(Boolean);
      const list = allProgress().filter(x => ids.includes(x.id));
      const target = !list.every(x => x.reviewed);
      withBatch(() => list.forEach(x => upsertItem("progress", data.progress, { id: x.id, reviewed: target, reviewedAt: target ? (x.reviewedAt || todayStr()) : null })));
      toast(target ? `這週 ${list.length} 筆都標記讀完` : "這週改回未讀");
      render();
      break;
    }
    case "progress-semester": ui.progressSemester = t.dataset.sem; ui.progressCourse = "all"; render(); break;

    case "timer-start": {
      const course = document.getElementById("timerCourse")?.value;
      if (course && local.settings.lastTimerCourse !== course) { local.settings.lastTimerCourse = course; saveLocal(); }
      timerStart(course);
      break;
    }
    case "timer-pause": timerPause(); break;
    case "timer-resume": timerResume(); break;
    case "timer-stop": timerStop(); break;
    case "timer-week-prev": ui.timerWeek = addDays(ui.timerWeek, -7); render(); break;
    case "timer-week-next": ui.timerWeek = addDays(ui.timerWeek, 7); render(); break;
    case "timer-week-today": ui.timerWeek = mondayOf(new Date()); render(); break;
    case "new-session": openSessionDialog(); break;
    case "delete-session":
      if (confirm("確定刪除這筆讀書時間嗎？")) { removeItem("sessions", id); toast("已刪除"); render(); }
      break;
    case "new-progress": openProgressDialog(); break;
    case "new-progress-ai": openProgressDialog("", { openAi: true }); break;
    case "gemini-parse-progress": parseProgressWithGemini(t.closest("form")); break;
    case "open-settings-from-ai": t.closest("dialog")?.close(); openSettings(); break;
    case "save-gemini-key": saveGeminiSettings(t.closest("form")); break;
    case "clear-gemini-key":
      if (confirm("確定清除這台裝置上的 Gemini API Key 嗎？")) clearGeminiSettings();
      break;
    case "edit-progress": openProgressDialog(id); break;
    case "delete-progress": {
      const form = t.closest("form");
      if (confirm("確定刪除這筆上課紀錄嗎？")) {
        removeItem("progress", form.id.value);
        t.closest("dialog").close();
        toast("已刪除紀錄");
        render();
      }
      break;
    }

    case "hw-filter": ui.hwFilter = t.dataset.filter; render(); break;
    case "new-homework": openHomeworkDialog(); break;
    case "edit-homework": openHomeworkDialog(id); break;
    case "toggle-homework": {
      const a = allAssignments().find(x => x.id === id);
      if (a) {
        upsertItem("assignments", assignmentBase(), { id, done: !a.done, ignored: false });
        toast(a.done ? "已標記為未完成" : "完成！");
        render();
      }
      break;
    }
    case "hw-ignore": {
      const a = allAssignments().find(x => x.id === id);
      if (a) {
        upsertItem("assignments", assignmentBase(), { id, ignored: !a.ignored, done: false });
        toast(a.ignored ? "已取消忽略" : "已忽略，可以在「已忽略」找到");
        render();
      }
      break;
    }
    case "hw-batch-toggle": ui.hwSelected = ui.hwSelected ? null : new Set(); render(); break;
    case "hw-select-group": {
      const ids = ui.hwGroups?.[t.dataset.group] || [];
      const all = ids.every(x => ui.hwSelected.has(x));
      ids.forEach(x => (all ? ui.hwSelected.delete(x) : ui.hwSelected.add(x)));
      render();
      break;
    }
    case "hw-batch": {
      const ids = [...ui.hwSelected];
      if (!ids.length) break;
      applyHomeworkBatch(ids, t.dataset.op);
      ui.hwSelected = new Set();
      render();
      break;
    }
    case "dialog-toggle-ignore": {
      const form = t.closest("form");
      form.dataset.toggleIgnore = "1";
      form.requestSubmit();
      break;
    }
    case "dialog-toggle-done": {
      // 連同備註一起儲存，並切換完成狀態
      const form = t.closest("form");
      form.dataset.toggleDone = "1";
      form.requestSubmit();
      break;
    }
    case "delete-homework": {
      const form = t.closest("form");
      if (confirm("確定刪除這項作業嗎？")) {
        removeItem("assignments", form.id.value);
        t.closest("dialog").close();
        toast("已刪除作業");
        render();
      }
      break;
    }

    case "export-local": exportLocal(); break;
    case "clear-local":
      if (!syncEnabled() && confirm("確定清除這台裝置上新增或修改的所有資料嗎？（repo 裡的資料不受影響）")) {
        local = normalizeLocal({ settings: local.settings });
        saveLocal();
        t.closest("dialog").close();
        toast("已清除本機資料");
        render();
      }
      break;
  }
});

document.addEventListener("submit", e => {
  const form = e.target;
  const kind = form.dataset.form;
  if (!kind) return;
  e.preventDefault();
  if (kind === "event") saveEvent(form);
  else if (kind === "progress") saveProgress(form);
  else if (kind === "homework") saveHomework(form);
  else if (kind === "session") saveSession(form);
  else if (kind === "courses") saveCourses();
  else if (kind === "settings") {
    saveSemesterSettings(form);
    saveLocal();
    form.closest("dialog").close();
    toast("設定已儲存");
    render();
  }
});

document.addEventListener("input", e => {
  const field = e.target.dataset.field;
  const row = e.target.closest(".course-row");
  if (!field || !row || !courseDraft) return;
  const r = courseDraft.rows.find(x => x.id === row.dataset.id);
  if (r) r[field] = e.target.value;
  if (field === "credits") {
    const list = courseDraft.rows.filter(x => itemSemester(x) === courseDraft.sem && !x.archived);
    document.getElementById("creditSum").textContent = `${list.length} 門課 · ${list.reduce((n, x) => n + (Number(x.credits) || 0), 0)} 學分`;
  }
});

document.addEventListener("change", e => {
  if (e.target.dataset.change === "hw-course") { ui.hwCourse = e.target.value; render(); }
  if (e.target.classList.contains("hw-select") && ui.hwSelected) {
    if (e.target.checked) ui.hwSelected.add(e.target.dataset.id);
    else ui.hwSelected.delete(e.target.dataset.id);
    render();
  }
  if (e.target.dataset.change === "settings-sem") fillSemesterSettings(e.target.form, e.target.value);
  if (e.target.dataset.change === "course-sem") { courseDraft.sem = e.target.value; renderCourseRows(); }
  if (e.target.id === "ai-photos") {
    const files = [...(e.target.files || [])];
    const info = document.getElementById("aiPhotoInfo");
    if (info) {
      info.textContent = files.length
        ? `已選 ${Math.min(files.length, 4)} 張照片${files.length > 4 ? "（最多取前 4 張）" : ""}`
        : "尚未選擇照片";
    }
  }
  if (e.target.id === "importFile") {
    const file = e.target.files[0];
    if (!file) return;
    file.text().then(text => {
      const parsed = JSON.parse(text);
      delete parsed.exportedAt;
      local = syncEnabled() ? mergeOverlays(local, normalizeLocal(parsed)) : normalizeLocal(parsed);
      saveLocal();
      document.getElementById("settingsDialog").close();
      toast("匯入完成");
      render();
    }).catch(() => toast("匯入失敗：檔案格式不正確"));
    e.target.value = "";
  }
});

// 點對話框外面的背景關閉
document.querySelectorAll("dialog").forEach(dlg => {
  dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
});

window.addEventListener("hashchange", () => { closeMobileSidebar(); ui.hwSelected = null; render(); window.scrollTo({ top: 0 }); });

// 每分鐘更新一次「現在時間」線與倒數
setInterval(() => {
  if (!document.querySelector("dialog[open]") && route() !== "progress") render();
}, 60000);

// 跨裝置同步：回到這個分頁、或每兩分鐘，抓一次其他裝置的變更
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !sync.meta.dirty) pullSync();
});
setInterval(() => {
  if (document.visibilityState === "visible" && !sync.meta.dirty) pullSync();
}, 120000);
window.addEventListener("beforeunload", e => {
  if (syncEnabled() && sync.meta.dirty) { e.preventDefault(); e.returnValue = ""; }
});

setSyncStatus(syncEnabled() ? "loading" : "off");
// 計時器每秒更新
setInterval(updateTimerUI, 1000);
updateTimerUI();

loadData().then(() => {
  render();
  if (syncEnabled()) pullSync();
});
