// 運営ログインの2段階認証(メールの認証コード・予備コード・コードを聞かない端末)とパスキー。
//
// 守らせる不変条件:
//   ① パスワードだけではログインできない。認証コードは画面の応答に載らない
//   ② 認証コードは6桁・10分・5回まで・1回だけ。送り直すと前のコードは使えない。送る回数には上限がある
//   ③ メールを送れなくても認証を省かない。予備コードは1回だけ使え、作り直すと前のものは使えない
//   ④ 「コードを聞かない端末」はそのアカウントだけに効き、解除・パスワード再設定で消える
//   ⑤ パスキーの登録と予備コードの作成は、メールのアカウントで入って15分以内だけ
//   ⑥ パスキーは、正しいドメイン・本人確認つきの応答だけを受け付け、削除・停止・再設定で使えなくなる
// 実行: node --test test/operator-two-factor.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { once } = require("node:events");

process.env.NODE_ENV = "production";
process.env.KTTA_APP_MODE = "entry";
process.env.DB_PATH = ":memory:";
process.env.ADMIN_KEY = "test-admin-key";
process.env.OWNER_KEY = "test-owner-key";
process.env.PUBLIC_BASE_URL = "https://accounts.example.invalid";

const db = require("../db");
const mailer = require("../mailer");
const { app } = require("../server");
const { twoStepLogin } = require("./_two-factor");

const ORIGIN = process.env.PUBLIC_BASE_URL;
const RP_ID = "accounts.example.invalid";
const PW = "Fixture-pass1";
const accounts = db.operatorAccounts;

async function makeAccount(email) {
  const invite = accounts.issue(email);
  return (await accounts.accept(invite.token, PW, "確認 太郎")).id;
}

// サーバーを立てて、IPの回数制限を避けるために呼び出しごとの送信元を変える
async function serve(t) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  let n = 0;
  const request = (url, { method = "GET", body, cookie, from = ORIGIN } = {}) => fetch(base + url, {
    method,
    headers: { Origin: from, "Content-Type": "application/json", "X-Forwarded-For": `198.51.${Math.floor(n / 250)}.${(n++ % 250) + 1}`,
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", ...(cookie && { Cookie: cookie }) },
    body: body && JSON.stringify(body),
  });
  const post = (url, body, cookie) => request(url, { method: "POST", body, cookie });
  return { request, post };
}
const cookies = r => r.headers.getSetCookie().map(c => c.split(";")[0]);
const cookieOf = (r, name) => cookies(r).find(c => c.startsWith(name + "=")) || "";
const session = r => cookieOf(r, "ktta_session");

test("① パスワードだけではログインできず、②認証コードは回数・期限・1回限りが効く", async t => {
  const { request, post } = await serve(t);
  const { codes } = twoStepLogin(t, mailer, post);
  const email = "code@example.invalid";
  await makeAccount(email);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const password = async () => {
    const r = await post("/api/auth/admin/password", { email, password: PW });
    assert.equal(r.status, 200);
    return { r, body: await r.json() };
  };
  const enter = (challenge, code) => post("/api/auth/admin/code", { challenge, code });
  const wrong = code => (code === "000000" ? "111111" : "000000");

  const first = await password();
  assert.equal(session(first.r), "", "パスワードだけではセッションを出さない");
  assert.equal(first.body.need_code, true);
  assert.equal(first.body.sent, true);
  assert.equal(first.body.to, "co****@example.invalid");
  assert.equal(codes.length, 1);
  assert.match(codes[0].code, /^\d{6}$/);
  assert.ok(!JSON.stringify(first.body).includes(codes[0].code), "応答にコードを載せない");
  assert.equal((await request("/api/tournaments", { cookie: "ktta_session=" + first.body.challenge })).status, 401);

  assert.equal((await enter(first.body.challenge, "12345")).status, 400, "桁が違うものは回数に数えない");
  for (let i = 0; i < 4; i++) assert.equal((await enter(first.body.challenge, wrong(codes[0].code))).status, 401);
  const fifth = await enter(first.body.challenge, wrong(codes[0].code));
  assert.equal(fifth.status, 429);
  assert.equal((await fifth.json()).restart, true);
  assert.equal((await enter(first.body.challenge, codes[0].code)).status, 401, "5回間違えたら正しいコードでも通らない");

  const second = await password();
  const code = codes.at(-1).code;
  // 全角やハイフン混じりでも通る
  const wide = code.replace(/\d/g, d => String.fromCharCode(0xff10 + Number(d)));
  const ok = await enter(second.body.challenge, wide.slice(0, 3) + " " + wide.slice(3));
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("set-cookie"), /ktta_session=.*HttpOnly; Secure; SameSite=Strict/);
  assert.equal(cookieOf(ok, "ktta_trusted"), "", "指定しなければ端末は覚えない");
  assert.equal((await request("/api/tournaments", { cookie: session(ok) })).status, 200);
  assert.equal((await enter(second.body.challenge, code)).status, 401, "コードは1回だけ");

  const third = await password();
  now += 10 * 60_000 + 1;
  const expired = await enter(third.body.challenge, codes.at(-1).code);
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).restart, false, "送り直せば続けられる");
  const old = codes.at(-1).code;
  assert.equal((await post("/api/auth/admin/code/resend", { challenge: third.body.challenge })).status, 200);
  const fresh = codes.at(-1).code;
  const early = await post("/api/auth/admin/code/resend", { challenge: third.body.challenge });
  assert.equal(early.status, 429);
  assert.equal((await early.json()).wait, 60);
  if (old !== fresh) assert.equal((await enter(third.body.challenge, old)).status, 401, "前のコードは使えない");
  assert.equal((await enter(third.body.challenge, fresh)).status, 200);

  // 別サイトからは受け付けない
  assert.equal((await request("/api/auth/admin/code", { method: "POST", body: {}, from: "https://other.example.invalid" })).status, 403);
});

test("② 送る回数の上限と、③ 送れないときも認証を省かず予備コードで入れる", async t => {
  const { request, post } = await serve(t);
  const { codes } = twoStepLogin(t, mailer, post);
  const email = "limit@example.invalid";
  const id = await makeAccount(email);
  const step = async () => (await post("/api/auth/admin/password", { email, password: PW })).json();
  for (let i = 0; i < 5; i++) assert.equal((await step()).sent, true);
  const limited = await step();
  assert.deepEqual([limited.need_code, limited.sent, limited.limited], [true, false, true]);
  assert.equal(codes.length, 5);

  const backup = accounts.security.regenerateBackupCodes(id);
  assert.equal(backup.length, 10);
  assert.equal(new Set(backup).size, 10);
  for (const c of backup) assert.match(c, /^\d{4}-\d{4}$/);
  const use = (challenge, code) => post("/api/auth/admin/backup-code", { challenge, code, remember: true });
  const ok = await use(limited.challenge, backup[0]);
  assert.equal(ok.status, 200);
  assert.equal(cookieOf(ok, "ktta_trusted"), "", "予備コードでは端末を覚えない");
  assert.equal((await request("/api/tournaments", { cookie: session(ok) })).status, 200);
  assert.equal((await use((await step()).challenge, backup[0])).status, 401, "予備コードは1回だけ");
  assert.equal(accounts.security.status(id).backup_codes_left, 9);
  assert.ok(db.getOwnerAudit(20).some(e => /^運営アカウント:予備コードでログイン acct-[0-9a-f]{8}$/.test(e.action)));
  const replaced = accounts.security.regenerateBackupCodes(id);
  assert.equal((await use((await step()).challenge, backup[1])).status, 401, "作り直すと前のコードは使えない");
  assert.equal((await use((await step()).challenge, replaced[1])).status, 200);

  // メールを送れないとき
  const other = "nomail@example.invalid";
  const otherId = await makeAccount(other);
  t.mock.method(mailer, "isEnabled", () => false);
  const r = await post("/api/auth/admin/password", { email: other, password: PW });
  const body = await r.json();
  assert.equal(session(r), "");
  assert.deepEqual([body.need_code, body.sent], [true, false]);
  t.mock.method(mailer, "isEnabled", () => true);
  t.mock.method(mailer, "sendOperatorLoginCode", async () => { throw new Error("送信失敗(合成)"); });
  const failed = await post("/api/auth/admin/password", { email: other, password: PW });
  assert.equal(session(failed), "");
  const failedBody = await failed.json();
  assert.equal(failedBody.sent, false);
  assert.equal((await post("/api/auth/admin/code/resend", { challenge: failedBody.challenge })).status, 502);
  assert.equal((await post("/api/auth/admin/backup-code", { challenge: failedBody.challenge, code: accounts.security.regenerateBackupCodes(otherId)[0] })).status, 200);

  // 間違いが続くと、そのアカウントの確認はしばらく受け付けない
  t.mock.method(mailer, "isEnabled", () => false);
  let locked;
  for (let i = 0; i < 12; i++) {
    const s = await (await post("/api/auth/admin/password", { email: other, password: PW })).json();
    locked = await post("/api/auth/admin/backup-code", { challenge: s.challenge, code: "0000-0000" });
  }
  assert.equal(locked.status, 429);
});

test("④ コードを聞かない端末は本人だけに効き、解除と再設定で消える。⑤ 本人の設定は入り直した直後だけ", async t => {
  const { request, post } = await serve(t);
  const { codes, login } = twoStepLogin(t, mailer, post);
  const email = "trust@example.invalid";
  const id = await makeAccount(email);
  await makeAccount("trust-other@example.invalid");
  const ok = await login(email, PW, { remember: true });
  const trusted = cookieOf(ok, "ktta_trusted");
  assert.ok(trusted);
  assert.match(ok.headers.getSetCookie().find(c => c.startsWith("ktta_trusted=")), /Path=\/api\/auth\/admin; .*HttpOnly; Secure; SameSite=Strict/);
  const sent = codes.length;
  const again = await post("/api/auth/admin/password", { email, password: PW }, trusted);
  assert.ok(session(again), "覚えた端末はコードなし");
  assert.equal(codes.length, sent);
  assert.equal((await post("/api/auth/admin/password", { email, password: "Wrong-pass9" }, trusted)).status, 401, "パスワードは省けない");
  const other = await (await post("/api/auth/admin/password", { email: "trust-other@example.invalid", password: PW }, trusted)).json();
  assert.equal(other.need_code, true, "別のアカウントには効かない");

  const cookie = session(again);
  const status = await (await request("/api/auth/admin/security", { cookie })).json();
  assert.deepEqual([status.passkeys, status.backup_codes_left, status.trusted_devices], [[], 0, 1]);
  assert.equal((await request("/api/auth/admin/security")).status, 401);
  const key = session(await post("/api/auth/admin/session", { key: process.env.ADMIN_KEY }));
  assert.equal((await request("/api/auth/admin/security", { cookie: key })).status, 403, "管理キーの画面には無い");
  assert.equal((await post("/api/auth/admin/backup-codes", {}, key)).status, 403);
  assert.equal((await request("/api/auth/admin/backup-codes", { method: "POST", body: {}, cookie, from: "https://other.example.invalid" })).status, 403);
  const made = await (await post("/api/auth/admin/backup-codes", {}, cookie)).json();
  assert.equal(made.codes.length, 10);

  const now = Date.now() + 16 * 60_000;
  const clock = t.mock.method(Date, "now", () => now);
  const late = await post("/api/auth/admin/backup-codes", {}, cookie);
  assert.equal(late.status, 403);
  assert.equal((await late.json()).relogin, true);
  assert.equal((await post("/api/auth/admin/passkeys/options", {}, cookie)).status, 403);
  clock.mock.restore();

  assert.equal((await request("/api/auth/admin/trusted-devices", { method: "DELETE", cookie })).status, 200);
  assert.equal((await (await post("/api/auth/admin/password", { email, password: PW }, trusted)).json()).need_code, true);

  const kept = cookieOf(await login(email, PW, { remember: true }), "ktta_trusted");
  const invite = accounts.issue(email);
  await accounts.accept(invite.token, "Replace-pass2", "");
  assert.equal((await (await post("/api/auth/admin/password", { email, password: "Replace-pass2" }, kept)).json()).need_code, true);
  assert.deepEqual(accounts.security.status(id), { passkeys: [], backup_codes_left: 0, backup_codes_total: 0, trusted_devices: 0 });
});

// ── 合成の認証器(端末の代わり) ──
const sha256 = data => crypto.createHash("sha256").update(data).digest();
function cbor(value) {
  const head = (major, n) => n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n])
    : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}
function authenticator() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = crypto.randomBytes(32);
  let counter = 0;
  let userHandle = "";
  const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const counterBytes = () => { const b = Buffer.alloc(4); b.writeUInt32BE(++counter); return b; };
  return {
    create(options, { origin = ORIGIN, flags = 0x45 } = {}) {
      userHandle = options.user.id;
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
      const length = Buffer.alloc(2); length.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([sha256(RP_ID), Buffer.from([flags]), counterBytes(), Buffer.alloc(16), length, credentialId, cose]);
      const id = credentialId.toString("base64url");
      return { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: {
        clientDataJSON: clientData("webauthn.create", options.challenge, origin).toString("base64url"),
        attestationObject: cbor({ fmt: "none", attStmt: {}, authData }).toString("base64url"), transports: ["internal"] } };
    },
    get(options, { origin = ORIGIN, flags = 0x05, rpId = RP_ID } = {}) {
      const authData = Buffer.concat([sha256(rpId), Buffer.from([flags]), counterBytes()]);
      const data = clientData("webauthn.get", options.challenge, origin);
      const signature = crypto.sign("sha256", Buffer.concat([authData, sha256(data)]), privateKey);
      const id = credentialId.toString("base64url");
      return { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: {
        clientDataJSON: data.toString("base64url"), authenticatorData: authData.toString("base64url"),
        signature: signature.toString("base64url"), userHandle } };
    },
  };
}

test("⑥ パスキーを登録してログインでき、おかしい応答・削除・停止は通らない", async t => {
  const { request, post } = await serve(t);
  const { login } = twoStepLogin(t, mailer, post);
  const email = "passkey@example.invalid";
  const id = await makeAccount(email);
  const cookie = session(await login(email, PW));
  const device = authenticator();

  const begin = async () => (await post("/api/auth/admin/passkeys/options", {}, cookie)).json();
  const first = await begin();
  assert.equal(first.options.rp.id, RP_ID);
  assert.equal(first.options.authenticatorSelection.userVerification, "required");
  assert.equal(first.options.authenticatorSelection.residentKey, "required");
  const register = (flow, response, c = cookie) => post("/api/auth/admin/passkeys", { flow, response }, c);
  assert.equal((await register(first.flow, device.create(first.options, { origin: "https://evil.example.invalid" }))).status, 400);
  assert.equal((await register(first.flow, device.create(first.options))).status, 400, "登録の受付は1回だけ");
  const noVerify = await begin();
  assert.equal((await register(noVerify.flow, device.create(noVerify.options, { flags: 0x41 }))).status, 400, "本人確認なしは不可");
  const second = await begin();
  const created = device.create(second.options);
  assert.equal((await register(second.flow, created)).status, 201);
  const status = await (await request("/api/auth/admin/security", { cookie })).json();
  assert.equal(status.passkeys.length, 1);
  assert.equal(status.passkeys[0].name, "iPhone");
  assert.equal(status.passkeys[0].last_used, null);
  const third = await begin();
  assert.deepEqual(third.options.excludeCredentials.map(c => c.id), [created.id]);

  const options = async () => (await post("/api/auth/admin/passkey/options", {})).json();
  const verify = (flow, response) => post("/api/auth/admin/passkey/verify", { flow, response });
  const a = await options();
  assert.equal(a.options.userVerification, "required");
  assert.deepEqual(a.options.allowCredentials || [], []);
  const assertion = device.get(a.options);
  const ok = await verify(a.flow, assertion);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).principal_id, id);
  assert.equal((await request("/api/tournaments", { cookie: session(ok) })).status, 200);
  assert.equal((await verify(a.flow, assertion)).status, 401, "同じ応答は使い回せない");
  const b = await options();
  assert.equal((await verify(b.flow, assertion)).status, 401, "別の受付に古い署名は使えない");
  for (const bad of [{ origin: "https://evil.example.invalid" }, { flags: 0x01 }, { rpId: "evil.example.invalid" }]) {
    const o = await options();
    assert.equal((await verify(o.flow, device.get(o.options, bad))).status, 401, JSON.stringify(bad));
  }
  const stranger = await options();
  assert.equal((await verify(stranger.flow, authenticator().get(stranger.options))).status, 401, "登録していない端末");

  const passkeyId = status.passkeys[0].id;
  const otherEmail = "passkey-other@example.invalid";
  await makeAccount(otherEmail);
  const otherCookie = session(await login(otherEmail, PW));
  assert.equal((await request("/api/auth/admin/passkeys/" + passkeyId, { method: "DELETE", cookie: otherCookie })).status, 404, "他人のは消せない");
  assert.equal((await request("/api/auth/admin/passkeys/" + passkeyId, { method: "DELETE", cookie })).status, 200);
  const gone = await options();
  assert.equal((await verify(gone.flow, device.get(gone.options))).status, 401, "削除したら使えない");

  const again = await begin();
  const device2 = authenticator();
  assert.equal((await register(again.flow, device2.create(again.options))).status, 201);
  accounts.disable(id);
  const afterDisable = await options();
  assert.equal((await verify(afterDisable.flow, device2.get(afterDisable.options))).status, 401, "停止したら使えない");
  assert.equal(accounts.security.status(id).passkeys.length, 0);
  assert.ok(db.getOwnerAudit(20).some(e => /^運営アカウント:パスキーを登録 acct-[0-9a-f]{8}$/.test(e.action)));
  assert.ok(!JSON.stringify(db.getOwnerAudit(50)).includes(email));
});

test("管理キーの画面を先に出すのは、認証コードのメールを送れないサーバーの未ログインだけ", async t => {
  const { request } = await serve(t);
  let enabled = true;
  t.mock.method(mailer, "isEnabled", () => enabled);
  const who = async () => (await request("/api/auth/session")).json();
  assert.deepEqual(await who(), { authenticated: false });
  enabled = false;
  assert.deepEqual(await who(), { authenticated: false, key_login_first: true });
});

test("送れなかった回は上限に数えず、パスワードを再設定すると送信回数も数え直す", async () => {
  const email = "limit-reset@example.invalid";
  const id = await makeAccount(email);
  const security = accounts.security;
  const checked = await accounts.checkPassword(email, PW);
  // 送れなかった回は何回続いても上限にならない
  for (let i = 0; i < 8; i++) {
    const started = security.begin(id, checked.passwordHash);
    assert.ok(started.code, "失敗が続いても次のコードを作れる");
    security.sendFailed(started.challenge);
  }
  // 送れた回は上限に数える
  for (let i = 0; i < 5; i++) assert.ok(security.begin(id, checked.passwordHash).code);
  assert.equal(security.begin(id, checked.passwordHash).limited, true);
  // 再設定した本人は、すぐに認証コードを受け取れる
  const invite = accounts.issue(email);
  await accounts.accept(invite.token, "Fixture-pass2", "確認 太郎");
  const after = await accounts.checkPassword(email, "Fixture-pass2");
  assert.ok(security.begin(id, after.passwordHash).code);
});
