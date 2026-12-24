// 退避用タイマーと直近の退避結果を確認し、停止や失敗を運営の通知に渡す。
"use strict";

const { execFileSync } = require("node:child_process");
const { checkHealth } = require("../lib/entry-mail-r2-health");
const mailer = require("../mailer");

function unitState(unit, key) {
  return execFileSync("/bin/systemctl", ["show", "--value", "--property", key, unit],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 4000, maxBuffer: 4096 }).trim();
}

function readUnits() {
  try {
    const timer = unitState("ktta-entry-mail-r2.timer", "ActiveState");
    if (!timer) return null;
    if (timer !== "active") return { timerActive: false };
    const result = unitState("ktta-entry-mail-r2.service", "Result");
    return result ? { timerActive: true, backupFailed: !["success", "exec-condition"].includes(result) } : null;
  } catch {
    return null;
  }
}

if (require.main === module) {
  process.umask(0o077);
  const dbPath = process.env.DB_PATH || "/var/data/tournament.db";
  checkHealth(dbPath, { units: readUnits(), notify: mailer.sendEntryMailR2Alert }).then(result => {
    const office_configured = mailer.isEnabled() && mailer.validRecipient(mailer.config.ADMIN_EMAIL);
    console.log("[entry-mail-r2-monitor] " + JSON.stringify({ ...result, office_configured }));
  }).catch(() => {
    console.error("[entry-mail-r2-monitor] 監視結果を保存できません");
    process.exitCode = 1;
  });
}
