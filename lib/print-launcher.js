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
  // Mac の起動ファイルだけ実行権を付ける。ZIPのバイト列を後から書き換えずに生成する。
  const options = { mtime: new Date(2026, 11, 18) };
  if (mac) Object.assign(options, { os: 3, attrs: 0o100755 * 65536 });
  return Buffer.from(zipSync({ [file]: strToU8(source) }, options));
};
