// 本番の運営者を観戦試演へ引き渡すための鍵を初回だけサーバーに作成し、配置と権限を検証する。
"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const destination = "/etc/ktta-demo-auth";
if (process.getuid() !== 0) throw new Error("サーバー管理者として実行してください");
const gid = Number(execFileSync("id", ["-g", "ktta"], { encoding: "utf8" }));
if (!Number.isInteger(gid) || gid <= 0) throw new Error("本番サービスのグループを確認できません");

if (!fs.existsSync(destination)) {
  const staging = fs.mkdtempSync("/etc/.ktta-demo-auth-");
  const privateFile = path.join(staging, "private.pem");
  const publicFile = path.join(staging, "public.pem");
  try {
    const keys = crypto.generateKeyPairSync("ed25519");
    fs.writeFileSync(privateFile, keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    fs.chownSync(privateFile, 0, gid);
    fs.chmodSync(privateFile, 0o640);
    fs.writeFileSync(publicFile, keys.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
    fs.chmodSync(publicFile, 0o644);
    fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, destination);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
const privateFile = path.join(destination, "private.pem");
const publicFile = path.join(destination, "public.pem");
const privateInfo = fs.lstatSync(privateFile), publicInfo = fs.lstatSync(publicFile), dir = fs.lstatSync(destination);
if (!privateInfo.isFile() || !publicInfo.isFile() || !dir.isDirectory() ||
    privateInfo.uid !== 0 || publicInfo.uid !== 0 || dir.uid !== 0 ||
    privateInfo.gid !== gid || (privateInfo.mode & 0o777) !== 0o640 ||
    (publicInfo.mode & 0o777) !== 0o644 || (dir.mode & 0o777) !== 0o755 ||
    crypto.createPublicKey(fs.readFileSync(privateFile)).export({ type: "spki", format: "pem" }) !== fs.readFileSync(publicFile, "utf8")) {
  throw new Error("デモの引渡し設定の権限または組み合わせに問題があります");
}
console.log("デモの引渡し設定を確認しました。鍵の内容は表示していません。");
