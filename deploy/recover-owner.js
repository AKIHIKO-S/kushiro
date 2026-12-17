"use strict";

// Web側には接続しない。管理用SSHで、事前に固定した一人だけを復旧する。
const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline/promises");
const Database = require("better-sqlite3");
const { normalizeEmail, validEmail } = require("../lib/operator-accounts");
const { createLoginSecurity } = require("../lib/login-security");
const { createSecurityMonitor } = require("../lib/security-monitor");
const emergency = require("../lib/emergency-admin");

function account(db, email) {
  const address = normalizeEmail(email);
  const row = validEmail(address) && db.prepare(`SELECT id, disabled, owner_granted FROM operator_accounts
    WHERE email=? AND approved=1 AND password_hash IS NOT NULL`).get(address);
  if (!row) throw new Error("復旧対象を確認できません");
  const digest = crypto.createHash("sha256").update(JSON.stringify(["KTTA-recovery-v1", row.id, address])).digest("hex");
  return { ...row, digest };
}

function prepare(db, email) {
  const row = account(db, email);
  if (row.disabled || !row.owner_granted || !createLoginSecurity(() => db).hasPasskey(row.id)) {
    throw new Error("パスキー登録済みで利用中のオーナーだけを指定できます");
  }
  return row.digest;
}

function readPin(file, uid = 0) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== uid || info.mode & 0o022 || info.size > 65) throw new Error("復旧設定の権限を確認してください");
    const buf = Buffer.alloc(66);
    const pin = buf.toString("utf8", 0, fs.readSync(fd, buf));
    if (!/^[0-9a-f]{64}\n?$/.test(pin)) throw new Error("復旧設定が不正です");
    return pin.trim();
  } finally { fs.closeSync(fd); }
}

function recover(db, email, pin, monitor) {
  db.transaction(() => {
    const row = account(db, email);
    if (row.digest !== pin) throw new Error("事前指定した本人と一致しません");
    db.exec(`
      DELETE FROM operator_sessions;
      DELETE FROM operator_login_challenges;
      DELETE FROM operator_webauthn_flows;
      DELETE FROM operator_trusted_devices;
      UPDATE operator_accounts SET invite_hash=NULL, invite_expires=NULL;
    `);
    const security = createLoginSecurity(() => db);
    for (const other of db.prepare("SELECT id FROM operator_accounts WHERE owner_granted=1 AND id<>?").all(row.id)) {
      security.forget(other.id);
      db.prepare("UPDATE operator_accounts SET disabled=1, owner_granted=0 WHERE id=?").run(other.id);
    }
    security.forget(row.id);
    // 旧パスワードを無効化し、既存のメール再設定だけを許可する。
    db.prepare(`UPDATE operator_accounts SET disabled=0, owner_granted=1,
      password_hash='reset-required', passkey_remind_after=0 WHERE id=?`).run(row.id);
    monitor.record("recovery", { subject: row.id, route: "管理端末" });
  }).immediate();
}

async function main() {
  const [mode, base, ...extra] = process.argv.slice(2);
  if (!["--prepare", "--recover"].includes(mode) || !base?.startsWith("/") || extra.length ||
      !process.stdin.isTTY || !process.stdout.isTTY || process.getuid() === 0) {
    throw new Error("管理端末から ktta ユーザーで --prepare または --recover と大会DBの絶対パスを指定してください");
  }
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  let db, monitor;
  try {
    const email = await cli.question("事前指定する本人のメールアドレス：");
    if (mode === "--recover") {
      const answer = await cli.question("全員をログアウトし他のオーナーを停止します。実行するには「本人復旧」と入力：");
      if (answer !== "本人復旧") throw new Error("復旧を中止しました");
      const state = execFileSync("/bin/systemctl", ["show", "ktta.service", "-p", "ActiveState", "--value"], { encoding: "utf8" });
      if (state.trim() !== "inactive" || fs.lstatSync(emergency.path, { throwIfNoEntry: false })) {
        throw new Error("サービスを停止し、緊急許可を閉じてください");
      }
    }
    db = new Database(base + ".operators.db", { fileMustExist: true, readonly: mode === "--prepare" });
    if (mode === "--prepare") return process.stdout.write(prepare(db, email) + "\n");
    const pin = readPin("/etc/ktta-owner-recovery.sha256");
    monitor = createSecurityMonitor(base + ".security.db");
    recover(db, email, pin, monitor);
    process.stdout.write("復旧しました。再起動後にメールでパスワードを再設定し、パスキーを登録してください。\n");
  } finally {
    cli.close();
    db?.close();
    monitor?.close();
  }
}
if (require.main === module) main().catch(error => {
  process.stderr.write("復旧ツール停止：" + (error.code || error.message) + "\n");
  process.exitCode = 1;
});
module.exports = { prepare, readPin, recover };
