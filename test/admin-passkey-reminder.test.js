// パスキー未登録時の案内と、ログイン設定の表示条件を検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../public/admin/login-security.js"), "utf8");
const account = { kind: "account", expires_at: "2026-12-13T14:00:00.000Z" };

function setup(status, storage = new Map(), { supported = true, editing = false, mode = "entry", hash = "" } = {}) {
  const dialogs = [];
  const window = {
    location: { hash },
    PublicKeyCredential: supported ? function () {} : undefined,
    navigator: { credentials: { create() {}, get() {} } },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    TT: {
      h: (tag, attrs, ...children) => ({
        tag, attrs, children, addEventListener() {},
        replaceChildren(...nodes) { this.children = nodes.map(node => node === null ? String(node) : node); },
      }),
      api: { get: async () => status },
      openModal: (title, body) => { dialogs.push({ title, body }); },
    },
  };
  vm.runInNewContext(source, { window, document: { documentElement: { dataset: { appMode: mode } }, querySelector: () => editing ? {} : null } });
  return { prompt: window.LoginSecurity.prompt, openSettings: window.LoginSecurity.openSettings, dialogs };
}

test("ログインの設定には表示条件を満たす項目だけを描画する", async () => {
  const key = { id: "fixture", name: "合成端末", created: "2026-12-17" };
  for (const [passkeyRequired, passkeys, headings] of [
    [true, [], ["パスキー"]],
    [true, [key], ["パスキー", "予備コード"]],
    [false, [], ["パスキー", "予備コード", "コードを聞かない端末"]],
  ]) {
    const app = setup({ passkey_required: passkeyRequired, passkey_available: true, passkeys });
    await app.openSettings();
    const sections = app.dialogs[0].body.children;
    assert.ok(sections.every(section => section.tag === "section"), "非表示の項目はテキストノードにならない");
    assert.deepEqual(Array.from(sections, section => section.children[0].children[0]), headings);
  }
});

test("予備コードがあっても、パスキーが未登録ならログインごとに一度だけ案内する", async () => {
  const status = { passkey_available: true, passkeys: [], backup_codes_left: 3 };
  const storage = new Map();
  const first = setup(status, storage);
  await Promise.all([first.prompt(account), first.prompt(account)]);
  assert.deepEqual(first.dialogs.map(d => d.title), ["パスキーを登録しませんか"]);
  const again = setup(status, storage);
  await again.prompt(account);
  assert.equal(again.dialogs.length, 0, "同じセッションで再読込しても表示しない");
  await again.prompt({ ...account, expires_at: "2026-12-13T15:00:00.000Z" });
  assert.equal(again.dialogs.length, 1, "別のログインでは案内する");
});

test("登録済み、利用できない端末やサーバー、共通管理キーでは案内しない", async () => {
  const status = { passkey_available: true, passkeys: [], backup_codes_left: 0 };
  for (const [response, options, session] of [
    [{ ...status, passkeys: [{ id: "device" }] }, {}, account],
    [{ ...status, passkey_available: false }, {}, account],
    [status, { supported: false }, account],
    [status, {}, { ...account, kind: "key" }],
  ]) {
    const app = setup(response, new Map(), options);
    await app.prompt(session);
    assert.equal(app.dialogs.length, 0);
  }
});

test("入力を続けながら再ログインした場合もパスキー未登録の案内を表示する", async () => {
  const app = setup({ passkey_available: true, passkeys: [] }, new Map(), { editing: true });
  await app.prompt(account);
  assert.equal(app.dialogs.length, 0);
  await app.prompt(account, { afterReauth: true });
  assert.equal(app.dialogs.length, 1);
});

test("本番では未登録で案内対象の本人だけに任意の登録と見送りを提示する", async () => {
  const status = { passkey_available: true, passkeys: [] };
  const session = { ...account, passkey_required: true, principal_id: "first" };
  const app = setup(status);
  await app.prompt(session);
  await app.prompt({ ...session, passkey_prompt: false });
  assert.equal(app.dialogs.length, 0);
  await app.prompt({ ...session, passkey_prompt: true });
  await app.prompt({ ...session, passkey_prompt: true, principal_id: "second" });
  assert.equal(app.dialogs.length, 2);
  const text = JSON.stringify(app.dialogs[0].body);
  assert.match(text, /登録は任意/);
  assert.match(text, /今回は見送る/);
  const unsupported = setup(status, new Map(), { supported: false });
  await unsupported.prompt({ ...session, passkey_prompt: true });
  assert.equal(unsupported.dialogs.length, 0);
});

test("大会運営、進行、対戦票のQRではパスキー未登録でも案内で作業を遮らない", async () => {
  const status = { passkey_available: true, passkeys: [] };
  for (const options of [{ mode: "full" }, { mode: "spectator" }, { hash: "#operations" },
    { hash: "#operations/demo" }, { hash: "#paper=demo" }]) {
    const app = setup(status, new Map(), options);
    await app.prompt({ ...account, passkey_required: true, passkey_prompt: true });
    assert.equal(app.dialogs.length, 0);
  }
});
