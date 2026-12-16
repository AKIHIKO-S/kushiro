"use strict";

const fs = require("node:fs");
const { isIP } = require("node:net");

const path = "/run/ktta-emergency-admin";
const maxSeconds = 15 * 60;
const normalizeIp = value => String(value || "").toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");

// 常設の共通キー入口にしない。root 管理の短時間許可をリクエストごとに確認する。
function readEmergencyAdmin(file, clientIp, trustedUid = 0, now = Date.now()) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== trustedUid || (info.mode & 0o022) || info.size > 160) return null;
    const buf = Buffer.alloc(161);
    const size = fs.readSync(fd, buf);
    const parts = /^([a-f0-9]{32}) (\d{10}) ([0-9a-f:.]+)\n?$/i.exec(buf.toString("utf8", 0, size));
    if (!parts) return null;
    const [, id, deadline, ip] = parts;
    if (!isIP(ip) || normalizeIp(ip) !== normalizeIp(clientIp)) return null;
    const remaining = Number(deadline) - Math.ceil(now / 1000);
    return remaining > 0 && remaining <= maxSeconds ? { id, remaining } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { path, maxSeconds, readEmergencyAdmin };
