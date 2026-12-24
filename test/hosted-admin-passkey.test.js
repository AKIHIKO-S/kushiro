// ホスト版のログインとパスキーの適用範囲を検証する。一般業務と復旧・権限付与の条件を区別する。
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { authenticator } = require("./_passkey-authenticator");

const work = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-hosted-admin-"));
const marker = path.join(work, "emergency");
const origin = "https://hosted.example.invalid";
const password = "Fixture-pass1";
Object.assign(process.env, {
  NODE_ENV: "test", KTTA_TEST_PASSKEY_REQUIRED: "1", KTTA_TEST_EMERGENCY_FILE: marker, KTTA_APP_MODE: "entry",
  PUBLIC_BASE_URL: origin, DB_PATH: ":memory:", ADMIN_KEY: "fixture-admin", OWNER_KEY: "fixture-owner",
  ALLOW_LEGACY_KEY_HEADERS: "1",
});
const db = require("../db");
const mailer = require("../mailer");
const { app } = require("../server");
const accounts = db.operatorAccounts;
after(() => fs.rmSync(work, { recursive: true, force: true }));

async function serve(t) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  let nextIp = 2;
  return (url, { cookie, method = "GET", body, ip = "192.0.2." + nextIp++, source = origin, headers } = {}) => fetch(base + url, {
    method, headers: { Origin: source, "X-Forwarded-For": ip, "Content-Type": "application/json",
      ...(cookie && { Cookie: cookie }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const header = r => r.headers.get("set-cookie")?.split(";")[0] || "";
const cookie = token => "ktta_session=" + token;
const auth = "/api/auth/admin";
const sessionPath = "/api/auth/session";
const role = id => "/api/owner/operators/" + id + "/owner";

async function makeAccount(email, owner = false) {
  const { token } = accounts.issue(email);
  const { id } = await accounts.accept(token, password, "合成 担当");
  if (owner) assert.equal(accounts.setOwner(id, true).ok, true);
  return { id, email };
}

test("本番向け: 未登録ならメール認証で一般業務、予備コードは再登録専用。権限付与・復旧・復元はパスキーで本人確認", async t => {
  const request = await serve(t);
  const post = (url, body, who) => request(url, { method: "POST", body, cookie: who });
  const confirm = (url, body, who, key = "fixture-owner") => request(url, {
    method: "POST", body, cookie: who, headers: { "X-KTTA-Owner-Confirm": key },
  });
  const codes = new Map();
  t.mock.method(mailer, "isEnabled", () => true);
  t.mock.method(mailer, "sendOperatorLoginCode", async (address, code) => codes.set(address, code));
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const who = async session => (await request(sessionPath, { cookie: session })).json();
  const options = async (url, session, reauth = false) => {
    const result = await post(auth + url, reauth ? { reauth } : {}, session);
    assert.equal(result.status, 200, await result.clone().text());
    return result.json();
  };
  const deviceLogin = async (device, session, reauth = false) => {
    const req = await options("/passkey/options", session, reauth);
    const r = await post(auth + "/passkey/verify", { flow: req.flow, response: device.get(req.options), reauth }, session);
    assert.equal(r.status, 200, await r.clone().text());
    return header(r);
  };
  const enroll = async (setup, device) => {
    const opt = await options("/passkeys/options", setup);
    const result = await post(auth + "/passkeys", { flow: opt.flow, response: device.create(opt.options) }, setup);
    assert.equal(result.status, 201, await result.clone().text());
    assert.equal((await who(setup)).authenticated, false);
    return deviceLogin(device);
  };
  const passwordStep = async (email, trusted) => (await post(auth + "/password", { email, password }, trusted)).json();
  const owner = await makeAccount("owner-fixture@example.invalid", true);
  const general = await makeAccount("general-fixture@example.invalid");
  const old = cookie(accounts.createSession(owner.id).token);
  assert.equal((await who(old)).authenticated, false);
  assert.equal((await request("/api/tournaments", { cookie: old })).status, 401);

  const enrollment = async account => {
    const trusted = "ktta_trusted=" + accounts.security.trust(account.id).token;
    const step = await passwordStep(account.email, trusted);
    assert.equal(step.need_code, true, "既存の記憶済み端末も認証を省略しない");
    assert.equal(step.sent, true);
    assert.equal(step.enrollment, undefined);
    assert.equal(step.require_code, true);
    const r = await post(auth + "/code", { challenge: step.challenge, code: codes.get(account.email), remember: true });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal(r.headers.getSetCookie().length, 1);
    assert.deepEqual(await r.json(), { ok: true, principal_type: "admin", principal_id: account.id });
    return header(r);
  };
  const setup = await enrollment(owner);
  assert.equal((await who(setup)).passkey_prompt, true);
  assert.equal((await who(setup)).principal_type, "admin");
  assert.equal((await request("/api/tournaments", { cookie: setup })).status, 200);
  assert.equal((await request("/api/owner/operators", { cookie: setup })).status, 403);
  assert.equal((await post(role(general.id), { granted: true }, setup)).status, 403);
  assert.equal((await post(auth + "/backup-codes", {}, setup)).status, 403);
  const otherBrowser = await enrollment(owner);
  const pending = await passwordStep(owner.email);
  const pendingCode = codes.get(owner.email);

  const ownerDevice = authenticator(origin);
  let ownerCookie = await enroll(setup, ownerDevice);
  assert.equal((await who(otherBrowser)).authenticated, false);
  const pendingResponse = await post(auth + "/code", { challenge: pending.challenge, code: pendingCode });
  assert.equal(pendingResponse.status, 200);
  assert.equal((await who(header(pendingResponse))).principal_type, "admin", "登録前に発行したメール認証も通常権限に限る");
  assert.equal(accounts.createSession(owner.id, null, "email_otp"), null);
  assert.equal((await who(ownerCookie)).principal_type, "owner");
  assert.equal((await request("/api/owner/operators", { cookie: ownerCookie })).status, 200);
  assert.equal((await confirm(role(general.id), { granted: true }, ownerCookie)).status, 409, "登録済みパスキーのない相手は昇格させない");
  assert.equal((await confirm(role(owner.id), { granted: false }, ownerCookie)).status, 409, "最後のオーナーを維持する");

  const generalDevice = authenticator(origin);
  const generalCookie = await enroll(await enrollment(general), generalDevice);
  assert.equal((await who(generalCookie)).principal_type, "admin");
  assert.equal((await post(role(general.id), { granted: true }, generalCookie)).status, 403);
  clock += 16 * 60_000;
  for (const route of [role(general.id), "/api/admin/snapshots/restore", "/api/owner/restore-upload"]) {
    const stale = await post(route, { granted: true }, ownerCookie);
    assert.equal(stale.status, 403, route);
    assert.equal((await stale.json()).relogin, true, route);
  }
  const reauth = await options("/passkey/options", ownerCookie, true);
  assert.equal(reauth.options.allowCredentials.length, 1);
  ownerCookie = await deviceLogin(ownerDevice, ownerCookie, true);
  const grant = role(general.id);
  assert.equal((await post(grant, { granted: true }, ownerCookie)).headers.get("x-ktta-confirm"), "owner");
  assert.equal((await confirm(grant, { granted: true }, generalCookie)).status, 403);
  assert.equal((await confirm(grant, { granted: true }, ownerCookie, "fixture-admin")).status, 403);
  assert.equal(accounts.isOwner(general.id), false);
  assert.equal((await confirm(grant, { granted: true }, ownerCookie)).status, 200);
  assert.equal((await who(generalCookie)).principal_type, "owner");
  assert.equal((await post(grant, { granted: false }, ownerCookie)).status, 403);
  assert.equal((await confirm(grant, { granted: false }, ownerCookie)).status, 200);
  assert.equal((await who(generalCookie)).principal_type, "admin");

  const oldPlayer = db.createPlayer({ name: "合成 旧姓", team: "架空所属" });
  const newPlayer = db.createPlayer({ name: "合成 新姓", team: "架空所属" });
  const merge = "/api/players/" + oldPlayer.id + "/merge";
  const change = { duplicate_id: newPlayer.id, identity_change: { kind: "surname_change", name_source_id: newPlayer.id } };
  clock += 16 * 60_000;
  const ledgerChallenge = await post("/api/players/entry-furigana/apply", { dry_run: true, changes: [] }, ownerCookie);
  assert.equal(ledgerChallenge.status, 403);
  assert.equal(ledgerChallenge.headers.get("x-ktta-confirm"), "passkey", "実行専用の処理は dry_run で認証を省略しない");
  assert.equal((await confirm(merge, change, generalCookie)).status, 403, "一般のパスキーとキーでは不可");
  assert.equal((await confirm(merge, change)).status, 403, "キーだけでは不可");
  const preview = await (await post(merge, { ...change, dry_run: true }, ownerCookie)).json();
  assert.equal(preview.dry_run, true, "入力中のプレビューでは再認証不要");
  const apply = { ...change, preview_signature: preview.preview_signature, same_person_confirmed: true };
  const challenge = await confirm(merge, apply, ownerCookie);
  assert.equal(challenge.status, 403);
  assert.equal(challenge.headers.get("x-ktta-confirm"), "passkey", "専用キーがあっても古い本人確認では不可");
  assert.equal(db.getPlayer(newPlayer.id).id, newPlayer.id);
  ownerCookie = await deviceLogin(ownerDevice, ownerCookie, true);
  const foreign = await request(merge, { method: "POST", body: apply, cookie: ownerCookie, source: "https://untrusted.example.invalid" });
  assert.equal(foreign.status, 403);
  const applied = await post(merge, apply, ownerCookie);
  assert.equal(applied.status, 200, await applied.clone().text());
  const { merge_id } = await applied.json();
  assert.ok(merge_id);
  assert.equal(db.getPlayer(newPlayer.id).id, oldPlayer.id);
  assert.equal(db.getPlayer(oldPlayer.id).identity_history[0].old_name, oldPlayer.name);
  const undo = "/api/player-merges/" + merge_id + "/undo";
  const mode = "/api/app-mode";
  const switchMode = (value, who, extra = {}) => request(mode, { method: "PUT", body: { mode: value }, cookie: who, ...extra });
  assert.equal((await confirm(undo, {}, generalCookie)).status, 403);
  assert.equal((await switchMode("full", generalCookie)).status, 409, "運営担当者もサーバーの固定設定に従う");
  assert.equal((await switchMode("full", null, { headers: { "X-KTTA-Owner-Confirm": "fixture-owner" } })).status, 401);
  clock += 16 * 60_000;
  const deniedUndo = await confirm(undo, {}, ownerCookie);
  assert.equal(deniedUndo.status, 403);
  assert.equal(deniedUndo.headers.get("x-ktta-confirm"), "passkey");
  const locked = await switchMode("full", ownerCookie);
  assert.equal(locked.status, 409);
  assert.equal(locked.headers.get("x-ktta-confirm"), null);
  assert.equal(db.getPlayer(newPlayer.id).id, oldPlayer.id, "本人確認の前は統合状態を維持する");
  ownerCookie = await deviceLogin(ownerDevice, ownerCookie, true);
  assert.equal((await post(undo, {}, ownerCookie)).status, 200);
  assert.equal(db.getPlayer(newPlayer.id).id, newPlayer.id);
  assert.equal(db.getPlayer(oldPlayer.id).name, oldPlayer.name);
  assert.equal((await switchMode("full", ownerCookie)).status, 409, "サーバーの固定モードは維持する");
  delete process.env.KTTA_APP_MODE;
  try {
    assert.equal((await switchMode("full", ownerCookie, { source: "https://untrusted.example.invalid" })).status, 403);
    for (const nextMode of ["full", "entry"]) {
      const changed = await switchMode(nextMode, generalCookie);
      assert.equal(changed.headers.get("x-ktta-confirm"), null);
      assert.equal(changed.status, 200, await changed.clone().text());
      assert.deepEqual(await (await request(mode)).json(), { mode: nextMode, locked: false });
    }
    assert.equal(db.getPlayer(newPlayer.id).id, newPlayer.id, "モード切替で台帳は変更しない");
  } finally { process.env.KTTA_APP_MODE = "entry"; }
  for (const path of ["/api/owner/players/delete-all", "/api/admin/snapshots/restore", "/api/owner/restore-upload"]) {
    const guarded = await post(path, {}, ownerCookie);
    assert.equal(guarded.status, 403, path);
    assert.equal(guarded.headers.get("x-ktta-confirm"), "owner", path);
  }
  const audit = await (await request("/api/owner/audit", { cookie: ownerCookie })).json();
  const operator = account => "acct-" + account.id.slice(0, 8);
  assert.ok(audit.login_log.some(e => e.operator === operator(general) && e.method === "email_code" && e.name === "合成 担当"));
  assert.ok(audit.login_log.some(e => e.operator === operator(owner) && e.method === "passkey_reauth"));
  assert.ok(audit.login_log.some(e => e.operator === operator(owner) && e.method === "passkey"));
  const loginAudit = cookie => request("/api/owner/audit", { cookie });
  assert.equal((await loginAudit()).status, 403);
  assert.equal((await loginAudit(generalCookie)).status, 403);
  for (const kind of ["approved", "critical"]) {
    for (const path of ["/api/players/:id/merge", "/api/player-merges/:id/undo"])
      assert.ok(audit.security.events.some(e => e.kind === kind && e.route === path), path);
  }

  assert.equal((await post(auth + "/backup-codes", {}, ownerCookie)).status, 403);
  const backup = (await (await confirm(auth + "/backup-codes", {}, ownerCookie)).json()).codes[0];
  const reset = accounts.issueReset(owner.email);
  assert.equal((await post(auth + "/activate", { token: reset.token, password })).status, 200);
  assert.equal((await who(ownerCookie)).authenticated, false, "パスワード変更で既存セッションは失効");
  const routine = await passwordStep(owner.email);
  assert.equal(routine.has_passkey, true);
  assert.equal(routine.sent, true, "登録済みでも通常業務にはメール認証で入れる");
  const signedIn = await post(auth + "/code", { challenge: routine.challenge, code: codes.get(owner.email) });
  assert.equal(signedIn.status, 200);
  const routineCookie = header(signedIn);
  assert.equal((await who(routineCookie)).principal_type, "admin", "メール認証はオーナー権限を付与しない");
  assert.equal((await request("/api/tournaments", { cookie: routineCookie })).status, 200);
  for (const route of ["/passkeys/options", "/passkeys", "/backup-codes"])
    assert.equal((await post(auth + route, {}, routineCookie)).status, 403, route);
  assert.equal((await request(auth + "/passkeys/fixture", { method: "DELETE", cookie: routineCookie })).status, 403);
  assert.equal((await confirm("/api/owner/players/delete-all", {}, routineCookie)).status, 403);
  const demoKeys = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(work, "private.pem"), demoKeys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  fs.writeFileSync(path.join(work, "public.pem"), demoKeys.publicKey.export({ type: "spki", format: "pem" }));
  process.env.KTTA_TEST_DEMO_KEY_DIR = work;
  const launch = "/api/auth/demo-launch";
  for (const page of ["/admin", "/admin/", "/admin/index.html"])
    assert.equal((await request(page)).headers.get("referrer-policy"), "same-origin", page);
  assert.equal((await request("/entry/status")).headers.get("referrer-policy"), "no-referrer");
  assert.equal((await post(launch, {})).status, 401);
  assert.equal((await request(launch, { method: "POST", cookie: routineCookie, source: "null" })).status, 403);
  assert.equal((await request(launch, { method: "POST", cookie: routineCookie, source: "https://example.invalid" })).status, 403);
  const launched = await post(launch, {}, routineCookie);
  assert.equal(launched.status, 200);
  const handoff = await launched.text();
  assert.match(handoff, /method="post" action="https:\/\/ktta-platform-trial\./);
  const ticket = handoff.match(/name="ticket" value="([^"]+)"/)?.[1];
  assert.ok(require("../lib/demo-auth").verify(ticket));
  assert.doesNotMatch(handoff, /owner-fixture@example\.invalid/);
  const fallback = await passwordStep(owner.email);
  const recovery = await post(auth + "/backup-code", { challenge: fallback.challenge, code: backup });
  assert.equal(recovery.status, 200);
  assert.equal((await who(header(recovery))).enrollment_required, true);
  assert.equal((await request("/api/tournaments", { cookie: header(recovery) })).status, 401);
  const again = await passwordStep(owner.email);
  assert.equal((await post(auth + "/backup-code", { challenge: again.challenge, code: backup })).status, 401);
  const renewed = await enroll(header(recovery), authenticator(origin));
  assert.equal((await who(renewed)).principal_type, "owner");
  const logResponse = await loginAudit(renewed);
  assert.equal(logResponse.headers.get("cache-control"), "no-store");
  const { login_log: logins } = await logResponse.json();
  assert.equal(logins.filter(e => e.method === "backup_code").length, 1, "使用済みの予備コードは履歴を増やさない");
  assert.ok(logins.every(e => Number.isSafeInteger(e.occurred_at) &&
    Object.keys(e).sort().join(",") === "method,name,occurred_at,operator"));
  assert.doesNotMatch(JSON.stringify(logins), /@example\.invalid|Fixture-pass1/);
  const approved = await confirm("/api/owner/operators/" + general.id + "/passkey-recovery", {}, renewed);
  assert.equal(approved.status, 200);
  assert.equal((await who(generalCookie)).authenticated, false);
  assert.equal((await passwordStep(general.email)).sent, true, "再登録の許可後、メールで本人確認して再開できる");
});

test("案内の見送りは本人だけに7日間有効で、再ログイン時のメール認証は省略しない", async t => {
  const request = await serve(t);
  let now = Date.now(), code;
  t.mock.method(Date, "now", () => now);
  t.mock.method(mailer, "isEnabled", () => true);
  t.mock.method(mailer, "sendOperatorLoginCode", async (_, value) => { code = value; });
  const first = await makeAccount("defer@example.invalid");
  const second = await makeAccount("other@example.invalid");
  const login = async ({ email }, prompt) => {
    const credentials = { method: "POST", body: { email, password } };
    const step = await (await request(auth + "/password", credentials)).json();
    assert.ok(step.need_code && step.sent);
    const result = await request(auth + "/code", { method: "POST", body: { challenge: step.challenge, code } });
    const session = header(result);
    const me = await (await request(sessionPath, { cookie: session })).json();
    assert.equal(me.passkey_prompt, prompt);
    assert.equal(me.principal_type, "admin");
    return session;
  };
  const defer = auth + "/passkey-reminder/defer";
  const session = await login(first, true);
  assert.equal((await request(defer, { method: "POST" })).status, 401);
  assert.equal((await request(defer, { method: "POST", cookie: session, source: "https://other.example.invalid" })).status, 403);
  assert.equal((await request(defer, { method: "POST", cookie: session, body: { id: second.id } })).status, 200);
  await login(second, true);
  now += 7 * 86_400_000 - 1;
  const skipped = await login(first, false);
  assert.equal((await request(auth + "/passkeys/options", { method: "POST", cookie: skipped, body: {} })).status, 200);
  now++;
  await login(first, true);
});

test("本番向け: 共通キーは指定した時間・回線だけ。閉じたら既存セッションも失効する", async t => {
  const request = await serve(t);
  const ip = "192.0.2.100";
  const attempt = (type, key, address = ip, source = origin) => request("/api/auth/" + type + "/session", {
    method: "POST", body: { key }, ip: address, source,
  });
  const flags = async () => (await request(sessionPath, { ip })).json();
  assert.equal((await flags()).emergency_owner, false);
  assert.equal((await attempt("owner", "fixture-owner")).status, 403);
  assert.equal((await attempt("admin", "fixture-admin")).status, 403);
  const old = db.createAuthSession({ principal_type: "owner", principal_id: "fixture-legacy" });
  assert.equal((await request("/api/owner/operators", { ip, cookie: cookie(old.token) })).status, 403);
  const open = deadline => fs.writeFileSync(marker, crypto.randomBytes(16).toString("hex") + " " + deadline + " " + ip + "\n", { mode: 0o644 });
  const now = Math.floor(Date.now() / 1000);
  open(now + 910);
  assert.equal((await flags()).emergency_owner, false);
  open(now + 300);
  assert.equal((await flags()).emergency_owner, true);
  assert.equal((await request("/api/owner/operators", { ip, headers: { "X-Owner-Key": "fixture-owner" } })).status, 403);
  assert.equal((await attempt("owner", "fixture-owner", "192.0.2.101")).status, 403);
  assert.equal((await attempt("owner", "fixture-owner", ip, "https://other.example.invalid")).status, 403);
  const admitted = await attempt("owner", "fixture-owner");
  assert.equal(admitted.status, 200);
  assert.equal((await request("/api/owner/operators", { ip, cookie: header(admitted) })).status, 200);
  const emergencyAudit = await request("/api/owner/audit", { ip, cookie: header(admitted) });
  assert.equal(emergencyAudit.status, 200);
  assert.equal((await emergencyAudit.json()).login_log, undefined);
  const admin = await attempt("admin", "fixture-admin");
  assert.equal(admin.status, 200);
  assert.equal((await request("/api/tournaments", { ip, cookie: header(admin) })).status, 200);
  fs.unlinkSync(marker);
  assert.equal((await request("/api/owner/operators", { ip, cookie: header(admitted) })).status, 403);
  open(now + 300);
  assert.equal((await request("/api/owner/operators", { ip, cookie: header(admitted) })).status, 403);
  open(now - 1);
  assert.equal((await flags()).emergency_admin, false);
  assert.ok(db.getOwnerAudit(10).some(row => row.action === "緊急共通キーでログイン (owner)"));
});

test("本番向け: メール認証の運営担当者はモードを切り替えて組合せを取り込める。強制上書きは保護する", async t => {
  const request = await serve(t);
  const operator = await makeAccount("duty@example.invalid");
  const who = cookie(accounts.createSession(operator.id, null, "email_otp").token);
  const change = (mode, source) => request("/api/app-mode", { method: "PUT", cookie: who, body: { mode }, source });
  delete process.env.KTTA_APP_MODE;
  t.after(() => { process.env.KTTA_APP_MODE = "entry"; });
  assert.equal((await change("full", "https://other.example.invalid")).status, 403);
  const switched = await change("full");
  assert.equal(switched.status, 200);
  assert.equal(switched.headers.get("x-ktta-confirm"), null);
  assert.ok(db.getOwnerAudit().some(row => row.action === "app_mode:full" && row.operator));
  const { id } = db.createTournament({ name: "合成大会", date: "2099-01-01" });
  const route = "/api/tournaments/" + id + "/bracket/import";
  const send = body => request(route, { method: "POST", cookie: who, body });
  const data = { format: "tabletennis-seed-list-v1", event: "男子シングルス", placement: "as_drawn",
    players: [{ seed: 1, name: "合成 甲", team: "青組" }, { seed: 2, name: "合成 乙", team: "白組" }] };
  assert.equal((await request(route, { method: "POST", body: data })).status, 401);
  for (const dry_run of [true, false]) {
    const result = await send({ ...data, dry_run });
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(result.headers.get("x-ktta-confirm"), null);
    assert.equal(db.getEntrants(id, data.event).length, dry_run ? 0 : 2);
  }
  const first = db.exportBracket(id, data.event).matches[0];
  assert.ok(!db.finishMatchOp(first.id, { winner_slot: 1, sets: [[11, 5], [11, 6], [11, 7]] }).error);
  const added = { ...data, regenerate: false, players: data.players.map(p => ({ ...p, entry_round: 2 })) };
  for (const item of [data, added]) {
    const blocked = await send(item);
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json()).needs_force, true);
    assert.equal(db.getMatch(first.id).winner_entrant_id, first.player1_entrant_id);
  }
  const forced = { ...data, force: true };
  assert.equal((await send(forced)).status, 403);
  assert.equal((await send({ brackets: [{ brackets: [forced] }] })).status, 403);
  const other = { ...data, event: "女子シングルス" };
  assert.equal((await send(other)).status, 200);
  const match = db.exportBracket(id, other.event).matches[0];
  assert.ok(!db.finishMatchOp(match.id, { winner_slot: 2, walkover: true }).error);
  assert.equal((await send(other)).status, 400, "審判が記録した不戦勝も上書きしない");
  assert.equal(db.getMatch(match.id).winner_entrant_id, match.player2_entrant_id);
  const bye = { ...data, event: "シングルス", players: [...data.players, { seed: 3, name: "合成 丙", team: "白組" }] };
  assert.equal((await send(bye)).status, 200);
  db.autoAdvanceByes(id, bye.event);
  assert.ok(db.exportBracket(id, bye.event).matches.some(m => m.status_raw === "completed"));
  assert.equal((await send(bye)).status, 200, "空き枠による進出だけなら通常取込が可能");
  assert.equal((await request("/api/owner/audit", { cookie: who })).status, 403);
  assert.equal((await change("entry")).status, 200);
});
