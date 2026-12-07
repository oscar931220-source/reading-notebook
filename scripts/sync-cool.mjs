#!/usr/bin/env node
/*
  從 NTU COOL（Canvas LMS）抓取作業，寫入 data/cool.json。

  兩種方式擇一（都設定時優先用 COOL_ICS_URL）：
    COOL_ICS_URL  行事曆訂閱連結（COOL → 行事曆 → 「日曆摘要」），不需要 token
    COOL_TOKEN    存取權杖（NTU COOL 若有開放「新增存取權杖」才能用），可以知道是否已繳交
  選用：
    COOL_BASE       預設 https://cool.ntu.edu.tw（只有 token 模式會用到）
    COOL_KEEP_DAYS  保留幾天前已截止的作業，預設 30

  用法：COOL_ICS_URL='https://cool.ntu.edu.tw/feeds/calendars/user_xxx.ics' node scripts/sync-cool.mjs
*/

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const BASE = (process.env.COOL_BASE || "https://cool.ntu.edu.tw").replace(/\/+$/, "");
const TOKEN = (process.env.COOL_TOKEN || "").trim();
const ICS_URL = (process.env.COOL_ICS_URL || "").trim();
const KEEP_DAYS = Number(process.env.COOL_KEEP_DAYS || 30);
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "cool.json");
const cutoff = Date.now() - KEEP_DAYS * 86400000;
// 標題符合這些字就當成考試
const EXAM_RE = /(期中|期末|小|段)考|考試|測驗|\bexam\b|midterm|final exam|\bfinals?\b(?! project)|quiz/i;

/** 把時間轉成台灣時間字串 YYYY-MM-DDTHH:MM（網頁以這個格式顯示） */
function toTaipei(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Taipei",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(date).map(p => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/* ===================== 方式一：行事曆訂閱（ICS） ===================== */

function unescapeIcs(s) {
  return s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}

/** 解析 ICS 文字，回傳 VEVENT 物件陣列（屬性名稱 → { value, params }） */
function parseIcs(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // 展開折行：以空白或 tab 開頭的行接在上一行後面
  const unfolded = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length - 1] += line.slice(1);
    else unfolded.push(line);
  }

  const events = [];
  let cur = null;
  for (const line of unfolded) {
    if (line === "BEGIN:VEVENT") { cur = {}; continue; }
    if (line === "END:VEVENT") { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [name, ...params] = line.slice(0, colon).split(";");
    cur[name.toUpperCase()] = { value: line.slice(colon + 1), params: params.join(";") };
  }
  return events;
}

/** ICS 的 DTSTART：20261210T155900Z、20261210T235900（當地時間）、或 VALUE=DATE:20261210 */
function icsDue(prop) {
  if (!prop) return { due: "", time: null };
  const v = prop.value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return { due: "", time: null };
  const [, y, mo, d, h, mi, s, z] = m;
  if (!h) return { due: `${y}-${mo}-${d}`, time: new Date(`${y}-${mo}-${d}T23:59:59+08:00`).getTime() };
  if (z) {
    const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
    return { due: toTaipei(date), time: date.getTime() };
  }
  // 沒有 Z：視為台灣時間
  return { due: `${y}-${mo}-${d}T${h}:${mi}`, time: new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}+08:00`).getTime() };
}

async function fromIcs() {
  const res = await fetch(ICS_URL, { headers: { Accept: "text/calendar" } });
  if (!res.ok) {
    const err = new Error(`讀取行事曆訂閱連結失敗：${res.status} ${res.statusText}`);
    err.status = res.status;
    throw err;
  }
  const text = await res.text();
  if (!text.includes("BEGIN:VCALENDAR")) throw new Error("這個連結的內容不是行事曆（.ics）。請確認複製的是「日曆摘要」連結。");

  const events = parseIcs(text);
  const assignments = [];
  const calendarEvents = [];
  for (const ev of events) {
    const uid = ev.UID?.value || "";
    // Canvas 的作業 UID 長得像 event-assignment-123456；一般行事曆事件是 event-calendar-event-123
    const idMatch = uid.match(/assignment-(?:override-)?(\d+)/);
    if (!idMatch) {
      const evMatch = uid.match(/calendar-event-(\d+)/);
      if (!evMatch) continue;
      const start = icsDue(ev.DTSTART);
      const end = icsDue(ev.DTEND);
      if (!start.due) continue;
      if ((end.time || start.time) && (end.time || start.time) < cutoff) continue;
      let evTitle = unescapeIcs(ev.SUMMARY?.value || "（未命名事件）").trim();
      let evCourse = "";
      const m2 = evTitle.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
      if (m2) { evTitle = m2[1]; evCourse = m2[2]; }
      const allDay = start.due.length === 10;
      calendarEvents.push({
        id: `cool-ev-${evMatch[1]}`,
        title: evTitle,
        courseName: evCourse,
        start: start.due,
        // 整天事件的 DTEND 是隔天 00:00，不需要
        end: allDay ? "" : end.due,
        allDay,
        exam: EXAM_RE.test(evTitle),
        url: unescapeIcs(ev.URL?.value || "")
      });
      continue;
    }

    const { due, time } = icsDue(ev.DTSTART || ev.DTEND);
    if (time && time < cutoff) continue;

    // SUMMARY 格式通常是「作業名稱 [課程名稱]」
    let title = unescapeIcs(ev.SUMMARY?.value || "（未命名作業）").trim();
    let courseName = "";
    const cm = title.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
    if (cm) { title = cm[1]; courseName = cm[2]; }

    // 從 URL 取出課程 id，組成作業頁面連結
    const rawUrl = unescapeIcs(ev.URL?.value || "");
    const courseId = (rawUrl.match(/course_(\d+)/) || [])[1];
    const url = courseId ? `${BASE}/courses/${courseId}/assignments/${idMatch[1]}` : rawUrl;

    assignments.push({
      id: `cool-${idMatch[1]}`,
      title,
      courseName,
      courseId: courseId ? Number(courseId) : null,
      due,
      url
    });
  }
  console.log(`行事曆訂閱：共 ${events.length} 個事件，其中 ${assignments.length} 項作業、${calendarEvents.length} 個其他事件（${calendarEvents.filter(e => e.exam).length} 個考試）`);
  return { assignments, events: calendarEvents };
}

/* ===================== 方式二：Canvas API（需要 token） ===================== */

async function getAll(url) {
  const results = [];
  let next = `${BASE}${url}`;
  while (next) {
    const res = await fetch(next, { headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" } });
    if (!res.ok) {
      const err = new Error(`${res.status} ${res.statusText} — ${next}`);
      err.status = res.status;
      throw err;
    }
    const page = await res.json();
    results.push(...(Array.isArray(page) ? page : [page]));
    const link = res.headers.get("link") || "";
    const m = link.split(",").map(s => s.trim()).find(s => s.endsWith('rel="next"'));
    next = m ? m.slice(m.indexOf("<") + 1, m.indexOf(">")) : null;
  }
  return results;
}

async function fromApi() {
  const courses = await getAll("/api/v1/courses?enrollment_state=active&per_page=100");
  console.log(`找到 ${courses.length} 門進行中的課程`);
  const assignments = [];

  for (const course of courses) {
    if (!course.id || course.access_restricted_by_date) continue;
    const courseName = course.name || course.course_code || `課程 ${course.id}`;
    let list;
    try {
      list = await getAll(`/api/v1/courses/${course.id}/assignments?per_page=100&include[]=submission&order_by=due_at`);
    } catch (err) {
      console.log(`  略過「${courseName}」：${err.message}`);
      continue;
    }
    let kept = 0;
    for (const a of list) {
      if (a.published === false) continue;
      if (a.due_at && new Date(a.due_at).getTime() < cutoff) continue;
      const sub = a.submission || {};
      assignments.push({
        id: `cool-${a.id}`,
        title: a.name || "（未命名作業）",
        courseName,
        courseId: course.id,
        due: a.due_at ? toTaipei(new Date(a.due_at)) : "",
        url: a.html_url || "",
        points: a.points_possible ?? null,
        submitted: !!sub.submitted_at || ["submitted", "graded", "pending_review"].includes(sub.workflow_state)
      });
      kept++;
    }
    console.log(`  ${courseName}：${kept} 項作業`);
  }
  return { assignments, events: [] };
}

/* ===================== 主程式 ===================== */

async function main() {
  if (!ICS_URL && !TOKEN) {
    console.log("::warning::沒有設定 COOL_ICS_URL（或 COOL_TOKEN），略過 NTU COOL 同步。請到 repo 的 Settings → Secrets and variables → Actions 新增。");
    return;
  }

  const result = ICS_URL ? await fromIcs() : await fromApi();
  // 同一項可能因為不同分組出現多次，依 id 去重
  const unique = [...new Map(result.assignments.map(a => [a.id, a])).values()];
  unique.sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || a.id.localeCompare(b.id));
  const events = [...new Map(result.events.map(e => [e.id, e])).values()];
  events.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));

  // 內容沒變就不改檔，避免每次都產生 commit
  let previous = null;
  try { previous = JSON.parse(await readFile(OUT, "utf8")); } catch { /* first run */ }
  if (previous
    && JSON.stringify(previous.assignments) === JSON.stringify(unique)
    && JSON.stringify(previous.events || []) === JSON.stringify(events)) {
    console.log("作業和行事曆都沒有變化，不更新檔案。");
    return;
  }

  await writeFile(OUT, JSON.stringify({ syncedAt: new Date().toISOString(), assignments: unique, events }, null, 2) + "\n");
  console.log(`已寫入 ${unique.length} 項作業、${events.length} 個行事曆事件到 data/cool.json`);
}

main().catch(err => {
  if (err.status === 401 || err.status === 403) {
    console.error(ICS_URL
      ? "::error::NTU COOL 拒絕了行事曆訂閱連結。請重新到 COOL 行事曆複製「日曆摘要」連結，更新 COOL_ICS_URL。"
      : "::error::NTU COOL 拒絕了這個 token。token 可能過期或打錯，請重新產生並更新 COOL_TOKEN。");
  } else {
    console.error(`::error::同步失敗：${err.message}`);
  }
  process.exit(1);
});
