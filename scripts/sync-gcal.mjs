#!/usr/bin/env node
/*
  從 Google 日曆的 iCal（.ics）私密網址抓取行程，寫入 data/gcal.json。

  環境變數：
    GCAL_ICS_URL     Google 日曆的「iCal 格式私密網址」（可用換行或逗號放多個副日曆）
    GCAL_KEEP_DAYS   保留幾天前的行程，預設 30
    GCAL_FUTURE_DAYS 往前展開幾天內的行程（含重複行程），預設 90

  用法：GCAL_ICS_URL='https://calendar.google.com/calendar/ical/.../basic.ics' node scripts/sync-gcal.mjs
*/

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const RAW_URLS = (process.env.GCAL_ICS_URL || "").trim();
const KEEP_DAYS = Number(process.env.GCAL_KEEP_DAYS || 30);
const FUTURE_DAYS = Number(process.env.GCAL_FUTURE_DAYS || 90);
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "gcal.json");

const nowMs = Date.now();
const windowStartMs = nowMs - KEEP_DAYS * 86400000;
const windowEndMs = nowMs + FUTURE_DAYS * 86400000;
const EXAM_RE = /(期中|期末|小|段)考|考試|測驗|\bexam\b|midterm|final exam|\bfinals?\b(?! project)|quiz/i;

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

function toTaipeiDate(date) {
  return toTaipei(date).slice(0, 10);
}

function unescapeIcs(s) {
  return String(s || "").replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}

function parseIcs(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const unfolded = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length - 1] += line.slice(1);
    else unfolded.push(line);
  }

  const events = [];
  let cur = null;
  for (const line of unfolded) {
    if (line === "BEGIN:VEVENT") { cur = { EXDATE_LIST: [] }; continue; }
    if (line === "END:VEVENT") { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [rawName, ...params] = line.slice(0, colon).split(";");
    const name = rawName.toUpperCase();
    const entry = { value: line.slice(colon + 1), params: params.join(";") };
    if (name === "EXDATE") cur.EXDATE_LIST.push(entry);
    else cur[name] = entry;
  }
  return events;
}

/** 解析 ICS 日期時間，回傳 { str, time, allDay } */
function parseIcsTime(prop) {
  if (!prop) return { str: "", time: null, allDay: false };
  const v = prop.value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return { str: "", time: null, allDay: false };
  const [, y, mo, d, h, mi, s, z] = m;
  if (!h) {
    return {
      str: `${y}-${mo}-${d}`,
      time: new Date(`${y}-${mo}-${d}T00:00:00+08:00`).getTime(),
      allDay: true
    };
  }
  if (z) {
    const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
    return { str: toTaipei(date), time: date.getTime(), allDay: false };
  }
  // 無 Z 時視為台灣時間（含 TZID=Asia/Taipei）
  return {
    str: `${y}-${mo}-${d}T${h}:${mi}`,
    time: new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}+08:00`).getTime(),
    allDay: false
  };
}

function parseExdates(list) {
  const out = new Set();
  for (const entry of list || []) {
    for (const token of entry.value.split(",")) {
      const p = parseIcsTime({ value: token.trim(), params: entry.params });
      if (p.str) out.add(p.str.slice(0, 10));
    }
  }
  return out;
}

const BYDAY_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** 展開常見的 DAILY / WEEKLY 重複行程到視窗範圍內 */
function expandRrule(startInfo, durationMs, rruleStr, exdates) {
  const parts = Object.fromEntries(
    rruleStr.split(";").map(kv => kv.split("=")).filter(x => x.length === 2).map(([k, v]) => [k.toUpperCase(), v])
  );
  const freq = parts.FREQ;
  if (freq !== "DAILY" && freq !== "WEEKLY") {
    return [{ startMs: startInfo.time, endMs: startInfo.time + durationMs }];
  }

  const interval = Math.max(1, Number(parts.INTERVAL || 1));
  const count = parts.COUNT ? Number(parts.COUNT) : Infinity;
  const untilMs = parts.UNTIL ? (parseIcsTime({ value: parts.UNTIL }).time ?? windowEndMs) : windowEndMs;
  const limitMs = Math.min(windowEndMs, untilMs);

  const results = [];
  let generated = 0;

  if (freq === "DAILY") {
    let cur = startInfo.time;
    while (cur <= limitMs && generated < count && results.length < 200) {
      generated++;
      const dayKey = toTaipeiDate(new Date(cur));
      if (cur + durationMs >= windowStartMs && !exdates.has(dayKey)) {
        results.push({ startMs: cur, endMs: cur + durationMs });
      }
      cur += interval * 86400000;
    }
    return results;
  }

  // WEEKLY
  const startDateObj = new Date(startInfo.time);
  const startDow = new Date(`${toTaipeiDate(startDateObj)}T12:00:00+08:00`).getUTCDay();
  const byDays = parts.BYDAY
    ? parts.BYDAY.split(",").map(s => BYDAY_MAP[s.replace(/^[+-]?\d+/, "")]).filter(n => n != null)
    : [startDow];
  const uniqueDays = [...new Set(byDays)].sort((a, b) => a - b);

  // 回到起始那週的週日（保留原本的時分）
  let weekSundayMs = startInfo.time - startDow * 86400000;
  let guard = 0;
  while (weekSundayMs <= limitMs && generated < count && results.length < 200 && guard++ < 500) {
    for (const dow of uniqueDays) {
      const occMs = weekSundayMs + dow * 86400000;
      if (occMs < startInfo.time) continue;
      if (occMs > limitMs || generated >= count) break;
      generated++;
      const dayKey = toTaipeiDate(new Date(occMs));
      if (occMs + durationMs >= windowStartMs && !exdates.has(dayKey)) {
        results.push({ startMs: occMs, endMs: occMs + durationMs });
      }
    }
    weekSundayMs += interval * 7 * 86400000;
  }
  return results;
}

async function fetchOneCalendar(url, idx) {
  const res = await fetch(url, { headers: { Accept: "text/calendar" } });
  if (!res.ok) {
    const err = new Error(`讀取 Google 日曆 ICS 失敗（#${idx + 1}）：${res.status} ${res.statusText}`);
    err.status = res.status;
    throw err;
  }
  const text = await res.text();
  if (!text.includes("BEGIN:VCALENDAR")) {
    throw new Error("GCAL_ICS_URL 回傳的內容不是行事曆（.ics），請確認複製的是 Google 日曆的「iCal 格式私密網址」。");
  }

  const rawEvents = parseIcs(text);
  const items = [];

  for (const ev of rawEvents) {
    if ((ev.STATUS?.value || "").toUpperCase() === "CANCELLED") continue;
    const start = parseIcsTime(ev.DTSTART);
    if (!start.str || start.time == null) continue;
    const end = parseIcsTime(ev.DTEND);
    const durationMs = end.time != null && end.time > start.time
      ? end.time - start.time
      : (start.allDay ? 86400000 : 3600000);

    const uidBase = (ev.UID?.value || `${idx}-${start.str}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
    const title = unescapeIcs(ev.SUMMARY?.value || "（未命名行程）").trim();
    const location = unescapeIcs(ev.LOCATION?.value || "").trim();
    const note = unescapeIcs(ev.DESCRIPTION?.value || "").trim().slice(0, 300);
    const urlVal = unescapeIcs(ev.URL?.value || "").trim();
    const exdates = parseExdates(ev.EXDATE_LIST);

    const occurrences = ev.RRULE?.value
      ? expandRrule(start, durationMs, ev.RRULE.value, exdates)
      : [{ startMs: start.time, endMs: start.time + durationMs }];

    for (const occ of occurrences) {
      if (occ.endMs < windowStartMs || occ.startMs > windowEndMs) continue;
      if (start.allDay) {
        // 多天整天事件逐日展開（iCal DTEND 為隔天 00:00）
        const spanDays = Math.max(1, Math.min(14, Math.round((occ.endMs - occ.startMs) / 86400000)));
        for (let d = 0; d < spanDays; d++) {
          const dayStr = toTaipeiDate(new Date(occ.startMs + d * 86400000));
          items.push({
            id: `gcal-${uidBase}-${dayStr}`,
            title,
            start: dayStr,
            end: "",
            allDay: true,
            location,
            note,
            exam: EXAM_RE.test(title),
            url: urlVal
          });
        }
      } else {
        const startStr = toTaipei(new Date(occ.startMs));
        const endStr = toTaipei(new Date(occ.endMs));
        items.push({
          id: `gcal-${uidBase}-${startStr.replace(/[:-]/g, "")}`,
          title,
          start: startStr,
          end: endStr,
          allDay: false,
          location,
          note,
          exam: EXAM_RE.test(title),
          url: urlVal
        });
      }
    }
  }
  return items;
}

async function main() {
  const urls = RAW_URLS.split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  if (!urls.length) {
    console.log("::warning::沒有設定 GCAL_ICS_URL，略過 Google 日曆同步。請到 repo 的 Settings → Secrets and variables → Actions 新增。");
    return;
  }

  const all = [];
  for (let i = 0; i < urls.length; i++) {
    const items = await fetchOneCalendar(urls[i], i);
    all.push(...items);
  }

  const unique = [...new Map(all.map(e => [e.id, e])).values()];
  unique.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));

  let previous = null;
  try { previous = JSON.parse(await readFile(OUT, "utf8")); } catch { /* first run */ }
  if (previous && JSON.stringify(previous.events || []) === JSON.stringify(unique)) {
    console.log("Google 日曆沒有變化，不更新檔案。");
    return;
  }

  await writeFile(OUT, JSON.stringify({ syncedAt: new Date().toISOString(), events: unique }, null, 2) + "\n");
  console.log(`已寫入 ${unique.length} 個 Google 日曆行程到 data/gcal.json`);
}

main().catch(err => {
  console.error(`::error::Google 日曆同步失敗：${err.message}`);
  process.exit(1);
});
