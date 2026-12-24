// 申込修正で応答が途切れたときの画面を検証する。保存が分からない状態から同じ操作を再試行できるかを確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const code = fs.readFileSync(require.resolve("../public/shared/submission-editor.js"), "utf8");

function fixture(replies) {
  const calls = [];
  const context = {
    crypto: webcrypto, AbortController, setTimeout, clearTimeout,
    fetch: async (path, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ path, method: opts.method, body });
      return replies.shift()(body);
    },
  };
  context.window = context;
  vm.runInNewContext(code, context);
  return { saver: context.KTTASubEditor.createSaver("/api/submissions/synthetic", "PUT", "synthetic", ""), calls };
}
const failed = () => new Response("<html>Bad Gateway</html>", { status: 502 });
const missing = b => Response.json({ request_id: b.request_id, edit_state: "not_found" });
const saved = b => Response.json({ ok: true, request_id: b.request_id, edit_state: "saved", view: { submission: { id: "synthetic" } } });
const patch = { add: [{ event: "合成", name: "合成 選手" }] };

test("エラーページと内容のない200では成功にせず、同じ操作番号と内容で再試行する", async () => {
  const f = fixture([failed, failed, missing, () => Response.json({}), missing, missing, saved]);
  assert.match((await f.saver.save(patch)).error, /入力は残っています/);
  assert.equal(f.saver.pending, true);
  assert.match((await f.saver.save(patch)).error, /確認できません/);
  assert.equal(f.saver.pending, true);
  assert.equal((await f.saver.save()).ok, true);
  assert.equal(f.saver.pending, false);
  assert.deepEqual(f.calls.map(x => x.method), ["PUT", "POST", "POST", "PUT", "POST", "POST", "PUT"]);
  for (const call of f.calls) assert.deepEqual(call.body, f.calls[0].body);
  assert.ok(f.calls.filter(c => c.method === "POST").every(c => c.path.endsWith("/receipt")));
});

test("保存の応答だけが消えた場合は照会だけで回復し、同じ内容を再度書き込まない", async () => {
  const f = fixture([() => { throw new Error("synthetic disconnection"); }, saved]);
  assert.equal((await f.saver.save(patch)).ok, true);
  assert.deepEqual(f.calls.map(x => x.method), ["PUT", "POST"]);
});

test("全体を拒否した結果を受け取ったら編集に戻せる", async () => {
  const f = fixture([b => Response.json({ edit_state: "rejected", request_id: b.request_id, error: "入力を確認してください" }, { status: 400 }), saved]);
  assert.equal((await f.saver.save(patch)).error, "入力を確認してください");
  assert.equal(f.saver.pending, false);
  assert.equal((await f.saver.save(patch)).ok, true);
  assert.notEqual(f.calls[0].body.request_id, f.calls[1].body.request_id);
});
