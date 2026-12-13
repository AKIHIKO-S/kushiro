const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../public/admin/login-security.js"), "utf8");
const account = { kind: "account", expires_at: "2026-12-13T14:00:00.000Z" };

function setup(status, storage = new Map(), { supported = true, editing = false } = {}) {
  const dialogs = [];
  const window = {
    PublicKeyCredential: supported ? function () {} : undefined,
    navigator: { credentials: {} },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    TT: {
      h: (tag, attrs, ...children) => ({ tag, attrs, children }),
      api: { get: async () => status },
      openModal: (title, body) => { dialogs.push({ title, body }); },
    },
  };
  vm.runInNewContext(source, { window, document: { querySelector: () => editing ? {} : null } });
  return { prompt: window.LoginSecurity.prompt, dialogs };
}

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
