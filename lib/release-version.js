"use strict";

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

const INITIAL_VERSION = "1.00";
const VERSION_PATTERN = /^([1-9][0-9]*)\.([0-9]{2}|[1-9][0-9]{2,})$/;
// 試演サーバーには本番の /var/data を一切マウントしない。
const versionFile = () => process.env.KTTA_RELEASE_VERSION_FILE || (
  process.env.KTTA_APP_MODE === "spectator" && process.env.DB_PATH === "/var/lib/ktta-spectator-trial/tournament.db"
    ? "/var/lib/ktta-spectator-trial/ktta-release-version" : "/var/data/ktta-release-version"
);

function readVersion(file) {
  let version;
  try {
    version = fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    if (err.code === "ENOENT") return INITIAL_VERSION;
    throw err;
  }
  if (!VERSION_PATTERN.test(version)) throw new Error("保存済みの表示バージョンの形式が正しくありません");
  return version;
}

function releaseVersionLabel() {
  try {
    const v = readVersion(versionFile());
    return v === "2.00" ? "ver2.0" : "ver" + v;
  } catch {
    // 版番号ファイルに障害があっても申込や大会の画面は開けるようにする。
    return "";
  }
}

function publishReleaseVersion(kind, file = versionFile()) {
  if (kind !== "minor" && kind !== "major") throw new Error("更新区分は minor または major を指定してください");
  const [, major, minor] = VERSION_PATTERN.exec(readVersion(file));
  const version = kind === "major"
    ? (BigInt(major) + 1n) + ".00"
    : major + "." + String(BigInt(minor) + 1n).padStart(2, "0");
  const staging = file + "." + randomUUID();
  fs.writeFileSync(staging, version + "\n", { flag: "wx", mode: 0o644 });
  fs.renameSync(staging, file);
  return "ver" + version;
}

if (require.main === module) {
  // 既存の1系から大会運営版への初回配備だけメジャー更新。以降は従来の区分に従う。
  const kind = process.argv[2];
  const upgrade = kind === "minor" && readVersion(versionFile()).startsWith("1.");
  process.stdout.write(publishReleaseVersion(upgrade ? "major" : kind) + "\n");
}

module.exports = { releaseVersionLabel, publishReleaseVersion };
