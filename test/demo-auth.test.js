// 本番の運営者から観戦試演への引き継ぎを検証する。有効な引き継ぎが一度だけ使えることを確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { generateKeyPairSync } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("観戦デモには本番の運営者だけを一度引き渡し、共通キー・再利用・別オリジンは拒否する", async t => {
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-demo-auth-"));
  t.after(() => fs.rmSync(keys, { recursive: true, force: true }));
  const pair = generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(keys, "private.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  fs.writeFileSync(path.join(keys, "public.pem"), pair.publicKey.export({ type: "spki", format: "pem" }));
  Object.assign(process.env, { NODE_ENV: "test", DB_PATH: ":memory:", KTTA_APP_MODE: "spectator",
    KTTA_TEST_TRIAL_HANDOFF: "1", KTTA_TEST_DEMO_KEY_DIR: keys, ADMIN_KEY: "fixture-trial-key" });
  const demo = require("../lib/demo-auth");
  const db = require("../db");
  const demoTournament = require("../tools/seed-spectator-trial").seedSpectatorTrial(db);
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const old = db.createAuthSession({ principal_type: "admin", principal_id: "legacy", scope: {} });
  const ticket = demo.issue("sample@example.invalid");
  const signed = demo.verify(ticket);
  assert.ok(signed);
  assert.doesNotMatch(Buffer.from(ticket.split(".")[0], "base64url").toString(), /example/);
  const redeem = (token, origin = demo.production) => fetch(base + "/api/auth/demo-session", { method: "POST",
    headers: { Origin: origin }, body: new URLSearchParams({ ticket: token }), redirect: "manual" });
  assert.equal((await redeem(ticket, "https://example.invalid")).status, 403);
  const [payload, sig] = ticket.split(".");
  assert.equal((await redeem(payload + "." + (sig[0] === "A" ? "B" : "A") + sig.slice(1))).status, 403);
  assert.equal((await redeem(demo.issue("test", Date.now() - 61_000))).status, 403);
  const oldCookie = { Cookie: "ktta_session=" + old.token };
  assert.equal((await (await fetch(base + "/api/auth/session", { headers: oldCookie })).json()).authenticated, false);
  const keyLogin = await fetch(base + "/api/auth/admin/session", { method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ key: "fixture-trial-key" }) });
  assert.equal(keyLogin.status, 403);
  const accepted = await redeem(ticket);
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("location"), "/admin/#operations");
  assert.equal((await redeem(ticket)).status, 403);
  const headers = { Cookie: accepted.headers.get("set-cookie").split(";")[0] };
  assert.equal((await (await fetch(base + "/api/auth/session", { headers })).json()).principal_type, "admin");
  assert.equal((await fetch(base + "/api/tournaments", { headers })).status, 200);
  const match = db.getOperationState(demoTournament.id).on_table[0].id;
  const finish = await fetch(base + "/api/matches/" + match + "/finish", {
    method: "POST", headers: { ...headers, Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ winner_slot: 1, winner_sets: 3, loser_sets: 2, sets: [] }),
  });
  assert.equal(finish.status, 200, await finish.clone().text());
  assert.equal(db.getMatch(match).status, "completed");
  assert.equal((await fetch(base + "/api/owner/db-download", { headers })).status, 404);
  assert.equal((await fetch(base + "/api/auth/demo-launch", { method: "POST", headers: { ...headers, Origin: base } })).status, 404);
});
