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
const COLLECTIONS = ["events", "progress", "assignments"];

const data = {
  courses: [],
  schedule: [],
  progress: [],
  assignments: [],
  cool: { syncedAt: null, assignments: [] },
  loadError: ""
};

let local = loadLocal();

const ui = {
  weekStart: mondayOf(new Date()),
  progressCourse: "all",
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
  const start = local.settings.semesterStart;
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

function saveLocal() { localStorage.setItem(LOCAL_KEY, JSON.stringify(local)); }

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
  else if (!col.removed.includes(id)) col.removed.push(id);
  delete col.patch[id];
  saveLocal();
}

const coolBase = () => (data.cool.assignments || []).map(a => ({ ...a, source: "cool", done: a.done ?? !!a.submitted }));
const assignmentBase = () => [...data.assignments.map(a => ({ source: "manual", ...a })), ...coolBase()];

const allEvents = () => merged("events", data.schedule);
const allProgress = () => merged("progress", data.progress);
const allAssignments = () => merged("assignments", assignmentBase());

async function loadData() {
  const files = {
    courses: "data/courses.json",
    schedule: "data/schedule.json",
    progress: "data/progress.json",
    assignments: "data/assignments.json",
    cool: "data/cool.json"
  };
  await Promise.all(Object.entries(files).map(async ([key, path]) => {
    try {
      const res = await fetch(path, { cache: "no-store" });
      if (!res.ok) throw new Error(res.status);
      data[key] = await res.json();
    } catch {
      data.loadError = "有資料檔讀不到。若是直接雙擊打開 index.html，請改用 GitHub Pages 網址或本機伺服器開啟。";
    }
  }));
}

/* ===================== Courses ===================== */

function courseById(id) { return data.courses.find(c => c.id === id) || null; }

/** 用科目 id、名稱或 NTU COOL 的課名找出對應科目 */
function resolveCourse(item) {
  if (item.course) {
    const byId = courseById(item.course);
    if (byId) return byId;
  }
  const name = item.courseName || item.course || "";
  if (!name) return null;
  return data.courses.find(c => [c.name, ...(c.aliases || [])].some(n => n && (name.includes(n) || n.includes(name)))) || null;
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
  const opts = data.courses.map(c => `<option value="${esc(c.id)}" ${c.id === selected ? "selected" : ""}>${esc(c.name)}</option>`);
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
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

function notice() {
  return data.loadError ? `<div class="notice">${esc(data.loadError)}</div>` : "";
}

/* ===================== Router ===================== */

function route() {
  const name = (location.hash.replace(/^#\/?/, "").split("/")[0]) || "calendar";
  return ["calendar", "progress", "homework"].includes(name) ? name : "calendar";
}

function render() {
  const r = route();
  document.querySelectorAll(".nav a").forEach(a => a.classList.toggle("active", a.dataset.route === r));
  if (r === "calendar") renderCalendar();
  else if (r === "progress") renderProgress();
  else renderHomework();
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
  const assignments = allAssignments();
  const wn = weekNo(ws);
  const thisWeek = fmtDate(ws) === fmtDate(mondayOf(new Date()));

  const columns = days.map((d, i) => {
    const ds = fmtDate(d);
    const items = [];

    events
      .filter(ev => (ev.date ? ev.date === ds : Number(ev.day) === i + 1))
      .forEach(ev => {
        const s = Math.max(minTop, toMin(ev.start));
        const e = Math.min(maxBottom, Math.max(s + 20, toMin(ev.end)));
        if (s < maxBottom) items.push({ type: "event", ev, s, e });
      });

    assignments
      .filter(a => a.due && a.due.slice(0, 10) === ds)
      .forEach(a => {
        const t = a.due.length > 10 ? toMin(a.due.slice(11, 16)) : 23 * 60 + 59;
        const s = Math.min(Math.max(minTop, t - 30), maxBottom - 30);
        items.push({ type: "due", a, s, e: s + 30 });
      });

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
      return `
        <button class="cal-event ${c ? "" : "plain"}" style="${pos};${c ? `--c:${c.color}` : ""}"
          data-action="edit-event" data-id="${esc(ev.id)}" data-date="${ds}">
          <span class="ev-title">${esc(ev.title)}</span>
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

  const usedCourses = data.courses.filter(c => events.some(ev => resolveCourse(ev)?.id === c.id));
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
        <div class="cal-body">
          <div class="cal-times">${times}</div>
          ${columns}
        </div>
      </div>
    </div>

    <div class="legend">
      ${usedCourses.map(c => `<span><i style="--c:${c.color}"></i>${esc(c.name)}</span>`).join("")}
      <span><i class="plain"></i>其他行程</span>
      <span><i class="due"></i>作業截止</span>
    </div>
  `;
}

function openEventDialog({ id = "", date = todayStr(), start = "09:00", end = "10:00" } = {}) {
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
  form.location.value = ev?.location || "";
  form.note.value = ev?.note || "";

  dlg.querySelector("#eventDialogTitle").textContent = ev ? "修改行程" : "新增行程";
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

  const weekly = form.weekly.checked;
  const item = {
    id: form.id.value || uid("ev"),
    title,
    course: form.course.value || "",
    start,
    end,
    location: form.location.value.trim(),
    note: form.note.value.trim(),
    kind: form.course.value ? "class" : "other",
    day: weekly ? isoDow(date) : null,
    date: weekly ? null : date
  };
  upsertItem("events", data.schedule, item);
  document.getElementById("eventDialog").close();
  ui.weekStart = mondayOf(parseDate(date));
  toast(form.id.value ? "行程已更新" : "已新增行程");
  render();
}

/* ===================== Progress ===================== */

function renderProgress() {
  const entries = allProgress().sort((a, b) => b.date.localeCompare(a.date) || String(b.id).localeCompare(String(a.id)));
  const filter = ui.progressCourse;
  const shown = filter === "all" ? entries : entries.filter(e => resolveCourse(e)?.id === filter);

  const countFor = id => entries.filter(e => resolveCourse(e)?.id === id).length;
  const chips = `
    <div class="chips" role="group" aria-label="篩選科目">
      <button class="chip" data-action="progress-filter" data-course="all" aria-pressed="${filter === "all"}">全部 <span class="count">${entries.length}</span></button>
      ${data.courses.map(c => `
        <button class="chip" style="--c:${c.color}" data-action="progress-filter" data-course="${esc(c.id)}" aria-pressed="${filter === c.id}">
          <span class="dot"></span>${esc(c.name)} <span class="count">${countFor(c.id)}</span>
        </button>`).join("")}
    </div>`;

  const overview = filter === "all" ? `
    <div class="course-grid">
      ${data.courses.map(c => {
        const latest = entries.find(e => resolveCourse(e)?.id === c.id);
        return `
          <button class="course-card" style="--c:${c.color}" data-action="progress-filter" data-course="${esc(c.id)}">
            <h3>${esc(c.name)}</h3>
            <span class="latest">${latest ? esc(latest.title || latest.content.split("\n")[0]) : "還沒有紀錄"}</span>
            <span class="meta">${latest ? `最近：${mdDow(latest.date)} · 共 ${countFor(c.id)} 筆` : "—"}</span>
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

  const list = groups.length ? groups.map(g => {
    const ws = parseDate(g.ws);
    const wn = weekNo(ws);
    return `
      <section class="week-group">
        <h2>${wn ? `第 ${wn} 週` : `${md(ws)} 那週`}<small>${md(ws)} – ${md(addDays(ws, 6))}</small></h2>
        <div class="entry-list">
          ${g.items.map(e => {
            const c = resolveCourse(e);
            return `
              <article class="entry" style="--c:${c ? c.color : "var(--muted)"}">
                <div class="entry-head">
                  ${courseTag(e)}
                  ${e.title ? `<h3>${esc(e.title)}</h3>` : ""}
                  <span class="entry-date">${mdDow(e.date)}</span>
                  <span class="spacer"></span>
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
      <p>${filter === "all" ? "還沒有上課紀錄。" : "這科還沒有上課紀錄。"}</p>
      <button class="btn btn-primary" data-action="new-progress">＋ 新增第一筆</button>
    </div>`;

  app.innerHTML = `
    ${notice()}
    <div class="page-head">
      <div>
        <h1 class="display">讀書進度</h1>
        <p class="subtitle">每週上課教了什麼，一科一科記下來。</p>
      </div>
      <button class="btn btn-primary" data-action="new-progress">＋ 新增上課紀錄</button>
    </div>
    <div class="tip">
      <span class="tip-icon" aria-hidden="true">💬</span>
      <p>不想自己打字？把上課內容（文字或講義照片）傳給 Claude，說「幫我記到讀書進度」，Claude 會整理好寫進網站。</p>
    </div>
    ${overview}
    <div class="toolbar">${chips}</div>
    ${list}
  `;
}

function openProgressDialog(id = "") {
  const dlg = document.getElementById("progressDialog");
  const form = dlg.querySelector("form");
  form.reset();
  form.querySelector(".form-error").textContent = "";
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

  const todo = list.filter(a => !a.done);
  const done = list.filter(a => a.done);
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

  const item = a => {
    const info = dueInfo(a);
    const url = safeUrl(a.url);
    const isCool = a.source === "cool";
    return `
      <li class="hw-item ${a.done ? "done" : ""}">
        <button class="hw-check" data-action="toggle-homework" data-id="${esc(a.id)}" aria-pressed="${!!a.done}" aria-label="${a.done ? "標記為未完成" : "標記為完成"}">✓</button>
        <div class="hw-main">
          <div class="hw-title">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(a.title)} ↗</a>` : esc(a.title)}</div>
          <div class="hw-meta">
            ${courseTag(a)}
            ${isCool ? `<span class="badge">NTU COOL</span>` : ""}
            ${isCool && a.submitted ? `<span>已繳交</span>` : ""}
          </div>
          ${a.note ? `<p class="hw-note">${esc(a.note)}</p>` : ""}
        </div>
        <div class="hw-due ${info.cls}">
          <strong>${esc(info.date)}</strong>
          <span class="left">${esc(info.left)}</span>
          <div class="hw-actions">
            <button class="btn btn-sm" data-action="edit-homework" data-id="${esc(a.id)}">${isCool ? "備註" : "編輯"}</button>
          </div>
        </div>
      </li>`;
  };

  const shownGroups = groups.filter(g => g.items.length);
  const body = shownGroups.length ? shownGroups.map(g => `
      <section class="hw-group ${g.key}">
        <h2>${esc(g.title)} <span class="count">${g.items.length}</span></h2>
        <ul class="hw-list">${g.items.map(item).join("")}</ul>
      </section>`).join("") : `
      <div class="empty">
        <p>${ui.hwFilter === "done" ? "還沒有完成的作業。" : "目前沒有待交的作業 🎉"}</p>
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
    <div class="toolbar">
      <div class="chips" role="group" aria-label="篩選">
        ${filterBtn("todo", "未完成", todo.length)}
        ${filterBtn("done", "已完成", done.length)}
        ${filterBtn("all", "全部")}
      </div>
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
  `;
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
  dlg.showModal();
  (isCool ? form.note : form.title).focus();
}

function saveHomework(form) {
  const err = form.querySelector(".form-error");
  const existing = form.id.value ? allAssignments().find(x => x.id === form.id.value) : null;
  const toggleDone = form.dataset.toggleDone === "1";
  delete form.dataset.toggleDone;
  const done = toggleDone ? !existing?.done : (existing?.done || false);

  if (existing?.source === "cool") {
    upsertItem("assignments", assignmentBase(), { id: existing.id, note: form.note.value.trim(), done });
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
      done
    });
  }
  document.getElementById("homeworkDialog").close();
  toast(toggleDone ? (done ? "完成！" : "已改回未完成") : existing ? "作業已更新" : "已新增作業");
  render();
}

/* ===================== Settings ===================== */

function localCounts() {
  return COLLECTIONS.map(k => local[k].added.length + Object.keys(local[k].patch).length + local[k].removed.length);
}

function openSettings() {
  const dlg = document.getElementById("settingsDialog");
  const form = dlg.querySelector("form");
  form.semesterStart.value = local.settings.semesterStart || "";
  const [ev, pr, hw] = localCounts();
  dlg.querySelector("#localSummary").textContent =
    ev + pr + hw ? `目前本機有：行程 ${ev} 項、上課紀錄 ${pr} 項、作業 ${hw} 項變更。` : "目前沒有本機變更。";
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

    case "progress-filter": ui.progressCourse = t.dataset.course; render(); window.scrollTo({ top: 0 }); break;
    case "new-progress": openProgressDialog(); break;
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
        upsertItem("assignments", assignmentBase(), { id, done: !a.done });
        toast(a.done ? "已標記為未完成" : "完成！");
        render();
      }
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
      if (confirm("確定清除這台裝置上新增或修改的所有資料嗎？（repo 裡的資料不受影響）")) {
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
  else if (kind === "settings") {
    local.settings.semesterStart = form.semesterStart.value;
    saveLocal();
    form.closest("dialog").close();
    toast("設定已儲存");
    render();
  }
});

document.addEventListener("change", e => {
  if (e.target.dataset.change === "hw-course") { ui.hwCourse = e.target.value; render(); }
  if (e.target.id === "importFile") {
    const file = e.target.files[0];
    if (!file) return;
    file.text().then(text => {
      const parsed = JSON.parse(text);
      delete parsed.exportedAt;
      local = normalizeLocal(parsed);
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

window.addEventListener("hashchange", () => { closeMobileSidebar(); render(); window.scrollTo({ top: 0 }); });

// 每分鐘更新一次「現在時間」線與倒數
setInterval(() => {
  if (!document.querySelector("dialog[open]") && route() !== "progress") render();
}, 60000);

loadData().then(render);
