// 配備直後の稼働確認を検証する。HTTPの成功に加えて、応答本文が正常であることを条件にする。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { waitForHealth } = require("../deploy/wait-for-health");

async function mockHealth(t, respond) {
  const server = http.createServer((req, res) => {
    assert.equal(req.url, "/api/health");
    const [status, body] = respond();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test("503、壊れたJSON、200 ok:falseを待ち、200 ok:trueのみ正常とする", async t => {
  const sequence = [[503, '{"ok":false}'], [200, "<html>"], [200, '{"ok":false}'], [200, '{"ok":true}']];
  const port = await mockHealth(t, () => sequence.shift());
  assert.equal(await waitForHealth(port, { timeout: 3000, interval: 10 }), true);
  assert.equal(sequence.length, 0);
});

test("HTTP応答があっても異常が続けば配備を進めない", async t => {
  const port = await mockHealth(t, () => [200, '{"ok":false}']);
  assert.equal(await waitForHealth(port, { timeout: 150, interval: 15 }), false);
});
