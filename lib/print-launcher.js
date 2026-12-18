"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { zipSync, strToU8 } = require("fflate");

// 実行ファイルにはリクエスト由来のホスト名・大会名・利用者情報を入れない。
module.exports = function printLauncher(os, site, port) {
  if (!["mac","windows"].includes(os)) throw Error("印刷端末を確認してください");
  const mac = os === "mac";
  const file = mac ? "KTTA-Print.command" : "KTTA-Print.cmd";
  let origin;
  if (site === "live") origin = "https://ktta.kushirotta.jp";
  else if (site === "trial") origin = "https://ktta-platform-trial.sakusaku-pate.workers.dev";
  else if (site === "local" && Number.isInteger(port) && port > 0 && port <= 65535) origin = "http://localhost:" + port;
  else throw Error("接続先を確認してください");
  const source = fs.readFileSync(path.join(__dirname, "../standalone/print", file), "utf8")
    .replace("__DESK_URL__", origin + "/admin/?printDesk=1#operations/paper/test")
    .replace("__SITE__", site).replace(/\r?\n/g, mac ? "\n" : "\r\n");
  const bytes = Buffer.from(zipSync({ [file]: strToU8(source) }, {mtime:new Date(2026,11,18)}));
  if (mac) {
    // 同梱のfflate 0.3はUNIX属性を扱えない。単一ファイルの中央ディレクトリだけに実行権を付ける。
    const offset = bytes.readUInt32LE(bytes.length - 6);
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw Error("印刷用ファイルを作成できませんでした");
    bytes[offset + 5] = 3;
    bytes.writeUInt32LE(0o100755 * 65536, offset + 38);
  }
  return bytes;
};
