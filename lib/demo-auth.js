// 大会運営の本体から観戦試演へ、認証済みの運営者を引き渡すための短時間の認証情報を扱う。
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const production = "https://ktta.kushirotta.jp";
const trial = "https://ktta-platform-trial.sakusaku-pate.workers.dev";
const ttl = 60_000;

function key(kind) {
  const testDir = process.env.NODE_ENV === "test" && process.env.KTTA_TEST_DEMO_KEY_DIR;
  return fs.readFileSync(path.join(testDir || "/etc/ktta-demo-auth", kind + ".pem"));
}
function issue(account, now = Date.now()) {
  const actor = "demo-" + crypto.createHash("sha256").update(account).digest("hex").slice(0, 16);
  const id = crypto.randomBytes(24).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ aud: trial, actor, id, exp: now + ttl })).toString("base64url");
  const sig = crypto.sign(null, Buffer.from(payload), key("private")).toString("base64url");
  return payload + "." + sig;
}
function verify(token, now = Date.now()) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{1,400}\.[A-Za-z0-9_-]{86}$/.test(token)) return null;
  const [payload, sig] = token.split(".");
  if (!crypto.verify(null, Buffer.from(payload), key("public"), Buffer.from(sig, "base64url"))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return data.aud === trial && /^demo-[0-9a-f]{16}$/.test(data.actor) && /^[A-Za-z0-9_-]{32}$/.test(data.id)
      && Number.isSafeInteger(data.exp) && data.exp > now && data.exp <= now + ttl ? data : null;
  } catch { return null; }
}

module.exports = { production, trial, issue, verify };
