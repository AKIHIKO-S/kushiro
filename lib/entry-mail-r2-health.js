// 申込メールの送信記録の遠隔退避を監視する。退避の最終成功と監視通知の状態を別に記録する。
"use strict";

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

const MINUTE = 60_000;
const STALE_AFTER_MS = 15 * MINUTE;
const MONITOR_STALE_AFTER_MS = 3 * MINUTE;
const ALERT_RETRY_MS = 15 * MINUTE;
const states = new Set(["healthy", "waiting", "failed", "stopped", "stale", "check_failed"]);
const isTime = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
const isRecent = (value, now, age) => isTime(value) && value <= now && now - value < age;
const iso = value => isTime(value) ? new Date(value).toISOString() : null;

const recordPath = (dbPath, kind) => dbPath + ".entry-mail-r2-" + kind + ".json";

function readRecord(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 2048) return null;
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeRecord(file, value) {
  const temporary = file + "." + randomUUID();
  fs.writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  try { fs.renameSync(temporary, file); }
  catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

function recordSuccess(dbPath, count, now = Date.now()) {
  writeRecord(recordPath(dbPath, "success"), { completed_at: now, count });
}

function readSuccess(dbPath) {
  const value = readRecord(recordPath(dbPath, "success"));
  return isTime(value?.completed_at) && Number.isSafeInteger(value.count) && value.count >= 0 ? value : null;
}

function readMonitor(dbPath) {
  const value = readRecord(recordPath(dbPath, "monitor"));
  if (!states.has(value?.state) || !isTime(value.checked_at) || !isTime(value.first_checked_at)) return null;
  for (const key of ["incident_at", "attempted_at", "alerted_at"]) {
    if (value[key] !== null && !isTime(value[key])) return null;
  }
  return value;
}

function readHealth(dbPath, now = Date.now()) {
  const success = readSuccess(dbPath);
  const monitor = readMonitor(dbPath);
  let state = monitor?.state || "unconfirmed";
  if (monitor && !isRecent(monitor.checked_at, now, MONITOR_STALE_AFTER_MS)) state = "monitor_stale";
  if (state === "healthy" && !isRecent(success?.completed_at, now, STALE_AFTER_MS)) state = "stale";
  return { state, last_success_at: iso(success?.completed_at), record_count: success?.count ?? null,
    last_alert_at: iso(monitor?.alerted_at) };
}

async function checkHealth(dbPath, { units, notify, now = Date.now() }) {
  const success = readSuccess(dbPath);
  const previous = readMonitor(dbPath);
  const first = previous?.first_checked_at ?? now;
  const state = !units ? "check_failed"
    : !units.timerActive ? "stopped"
    : units.backupFailed ? "failed"
    : isRecent(success?.completed_at, now, STALE_AFTER_MS) ? "healthy"
    : !success && isRecent(first, now, STALE_AFTER_MS) ? "waiting" : "stale";

  const incident = state !== "healthy" && state !== "waiting";
  const current = { state, checked_at: now, first_checked_at: first,
    incident_at: incident ? (previous?.incident_at ?? now) : null,
    attempted_at: incident ? (previous?.attempted_at ?? null) : null,
    alerted_at: incident ? (previous?.alerted_at ?? null) : null };
  const send = incident && current.alerted_at === null &&
    (current.attempted_at === null || now - current.attempted_at >= ALERT_RETRY_MS);
  // 送信前に記録し、通信中にプロセスが落ちても、次の監視で連続送信しない。
  if (send) current.attempted_at = now;
  const file = recordPath(dbPath, "monitor");
  writeRecord(file, current);
  if (send && await notify({ state, checkedAt: now, lastSuccessAt: success?.completed_at ?? null })) {
    current.alerted_at = now;
    writeRecord(file, current);
  }
  return { ...readHealth(dbPath, now), notification_attempted: send };
}

module.exports = { recordSuccess, readHealth, checkHealth };
