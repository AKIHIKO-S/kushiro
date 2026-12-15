const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { once } = require("node:events");
const { test } = require("node:test");
const files = require("../public/shared/download-names");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
const { app } = require("../server");

test("運用文書の保存名は固定し、従来の閲覧・本文・拡張子を維持する", async t => {
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const docs = [
    ["OPERATIONS.md", "運用マニュアル"],
    ["UPDATE_WORKFLOW.md", "更新手順"],
    ["ORACLE_CLOUD_DEPLOY.md", "Oracle Cloud配備手順"],
    ["ORACLE_BEGINNER.md", "Oracle Cloud初心者向け手順"],
    ["CLOUDFLARE_SETUP.md", "Cloudflare設定手順"],
  ];
  for (const [doc, title] of docs) {
    const contents = fs.readFileSync(path.join(__dirname, "..", doc));
    for (const [suffix, method, mode] of [["", "GET", "inline"], ["?download=1&name=other.md", "GET", "attachment"],
      ["?download=1", "HEAD", "attachment"]]) {
      const res = await fetch(`${base}/${doc}${suffix}`, { method });
      assert.equal(res.status, 200, doc);
      assert.match(res.headers.get("content-type"), /^text\/plain/);
      assert.ok(res.headers.get("content-disposition").startsWith(mode + "; "));
      assert.equal(files.fromResponse(res, "fallback.md"), `KTTA Platform_${title}.md`);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), method === "GET" ? contents : Buffer.alloc(0));
    }
  }
  const missing = await fetch(base + "/unknown-manual.md?download=1", { method: "HEAD" });
  // 未登録URLは文書ではなく既存の共通画面へ回る。
  assert.equal(missing.headers.get("content-disposition"), null);
});
