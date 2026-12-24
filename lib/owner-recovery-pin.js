// オーナー復旧の照合に使う固定情報を読み取る。復旧操作と本人確認の流れはサーバー側が管理する。
"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const { normalizeEmail, validEmail } = require("./operator-accounts");

const pinFile = "/etc/ktta-owner-recovery.sha256";

function digestFor(id, email) {
  return crypto.createHash("sha256").update(JSON.stringify(["KTTA-recovery-v1", id, normalizeEmail(email)])).digest("hex");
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

// 権限が外された後も事前指定した本人だけに通知し、別のオーナーには転送しない。
function pinnedEmail(accounts, pin = readPin(pinFile)) {
  const row = accounts.find(a => validEmail(a.email) && digestFor(a.id, a.email) === pin);
  if (!row) throw new Error("復旧対象の通知先を確認できません");
  return normalizeEmail(row.email);
}

module.exports = { pinFile, digestFor, readPin, pinnedEmail };
