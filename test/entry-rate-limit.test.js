// 会場や学校で回線を共有して申込むときの制限を検証する。確認・照合と本送信の枠を個別に確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { createEntryRateLimit } = require("../lib/entry-rate-limit");

function request(n = 1, review, ip = "192.0.2.1") {
  return { ip, query: { review }, params: { id: "synthetic" },
    body: { receipt_key: n.toString(16).padStart(64, "0") },
    get: name => name === "X-Op-Id" ? "synthetic-" + n : undefined };
}
function invoke(middleware, req) {
  const result = { headers: {}, passed: false };
  const res = { setHeader(k, v) { result.headers[k] = String(v); },
    status(n) { result.status = n; return this; }, json(body) { result.body = body; return this; } };
  middleware(req, res, () => { result.passed = true; });
  return result;
}
function fixture(factory = createEntryRateLimit) {
  let time = 100_000;
  const limit = factory({ clientIp: req => req.ip, now: () => time });
  function call(kind, req) {
    const guard = invoke(limit.ipGuard, req);
    return guard.passed ? invoke(limit[kind], req) : guard;
  }
  return { limit, call, advance(ms) { time += ms; } };
}

test("同じNATの100操作は各2回の確認・照合と1回の送信を通過する", () => {
  const f = fixture();
  for (let n = 1; n <= 100; n++) {
    for (let i = 0; i < 2; i++) {
      assert.equal(f.call("review", request(n, "duplicates")).passed, true);
      assert.equal(f.call("receipt", request(n, "receipt")).passed, true);
    }
    assert.equal(f.call("submit", request(n)).passed, true);
  }
});

test("同じ操作の送信10・照合30・確認30を独立に制限する", () => {
  for (const [kind, query, max] of [["submit", undefined, 10], ["receipt", "receipt", 30], ["review", "duplicates", 30]]) {
    const f = fixture();
    for (let i = 0; i < max; i++) assert.equal(f.call(kind, request(1, query)).passed, true);
    const denied = f.call(kind, request(1, query));
    assert.equal(denied.status, 429);
    assert.equal(denied.body.code, "entry_rate_limited");
    assert.equal(denied.headers["Cache-Control"], "no-store");
    assert.match(denied.body.error, /待/);
    assert.equal(f.call("submit", request(2)).passed, true);
  }
});

test("キーとop_idを毎回偽装しても用途別IP上限を超えられない", () => {
  for (const [kind, query, max] of [["submit", undefined, 120], ["receipt", "receipt", 240], ["review", "duplicates", 240]]) {
    const f = fixture();
    for (let n = 1; n <= max; n++) assert.equal(f.call(kind, request(n, query)).passed, true);
    assert.equal(f.call(kind, request(max + 1, query)).status, 429);
    assert.equal(f.call(kind, request(max + 1, query, "192.0.2.2")).passed, true);
  }
});

test("解析前のIP防御はbodyを参照せず、解析後の直呼びでもIP防御が働く", () => {
  const f = fixture();
  const req = request();
  Object.defineProperty(req, "body", { get() { throw new Error("解析前参照"); } });
  assert.equal(invoke(f.limit.ipGuard, req).passed, true);
  for (let n = 1; n <= 119; n++) assert.equal(invoke(f.limit.submit, request(n)).passed, true);
  assert.equal(invoke(f.limit.submit, request(120)).status, 429);
});

test("テンプレート60回・取込20回は送信枠を消費しない", () => {
  const f = fixture();
  for (let n = 0; n < 60; n++) assert.equal(invoke(f.limit.template, request()).passed, true);
  assert.equal(invoke(f.limit.template, request()).status, 429);
  for (let n = 0; n < 20; n++) assert.equal(invoke(f.limit.upload, request()).passed, true);
  assert.equal(invoke(f.limit.upload, request()).status, 429);
  assert.equal(f.call("submit", request()).passed, true);
});

test("残り秒を切り上げて正確に返し、拒否では待ち時間を延長しない", () => {
  const f = fixture();
  for (let n = 0; n < 10; n++) f.call("submit", request());
  f.advance(12_345);
  let result = f.call("submit", request());
  assert.equal(result.headers["Retry-After"], "48");
  assert.equal(result.body.retry_after_seconds, 48);
  f.advance(47_654);
  result = f.call("submit", request());
  assert.equal(result.headers["Retry-After"], "1");
  assert.equal(result.body.retry_after_seconds, 1);
  f.advance(1);
  assert.equal(f.call("submit", request()).passed, true);
});

test("締切前の追加枠も送信150・確認300・照会300まで。上限到達時も照会は別枠", () => {
  const f = fixture(options => createEntryRateLimit({ ...options, deadlineAt: () => 130_000 }));
  for (let n = 1; n <= 150; n++) {
    for (let i = 0; i < 2; i++) assert.equal(f.call("review", request(n, "duplicates")).passed, true);
    assert.equal(f.call("submit", request(n)).passed, true);
  }
  assert.equal(f.call("review", request(151, "duplicates")).status, 429);
  const waiting = f.call("submit", request(151));
  assert.equal(waiting.status, 429);
  assert.equal(waiting.body.retry_after_seconds, 60);
  assert.equal(waiting.body.retry_past_deadline, true);
  for (let n = 1; n <= 300; n++) assert.equal(f.call("receipt", request(n, "receipt")).passed, true);
  assert.equal(f.call("receipt", request(301, "receipt")).status, 429);
});

test("追加枠はサーバーの締切前5分のみ。大会を切り替えても同じ回線の枠を共有する", () => {
  for (const [remaining, submit, receipt] of [[300_001, 120, 240], [300_000, 150, 300], [1, 150, 300], [0, 120, 300], [-300_000, 120, 240]]) {
    const f = fixture(options => createEntryRateLimit({ ...options, deadlineAt: () => 100_000 + remaining }));
    for (const [kind, query, max] of [["submit", undefined, submit], ["review", "duplicates", submit * 2], ["receipt", "receipt", receipt]]) {
      for (let n = 1; n <= max; n++) {
        const req = request(n, query);
        req.params.id = "event-" + n % 2;
        assert.equal(f.call(kind, req).passed, true, kind + " 残り" + remaining);
      }
      assert.equal(f.call(kind, request(max + 1, query)).status, 429);
    }
  }
});

test("締切直前でも同じ操作の連打と確認情報のない送信には追加枠を与えない", () => {
  const f = fixture(options => createEntryRateLimit({ ...options, deadlineAt: () => 130_000 }));
  for (let n = 1; n <= 110; n++) assert.ok(f.call("submit", request(n)).passed);
  for (let n = 0; n < 10; n++) assert.ok(f.call("submit", request(111)).passed);
  assert.equal(f.call("submit", request(111)).status, 429);
  const legacy = request(112);
  delete legacy.body.receipt_key;
  assert.equal(f.call("submit", legacy).status, 429);
  const invalid = request(113);
  invalid.body.receipt_key = "invalid";
  assert.equal(f.call("submit", invalid).status, 429);
  const noId = request(114);
  noId.get = () => undefined;
  assert.equal(f.call("submit", noId).status, 429);
  assert.ok(f.call("submit", request(115)).passed);
});

test("追加枠が終了しても超過分が失効するまでの待ち秒数を返す", () => {
  const f = fixture(options => createEntryRateLimit({ ...options, deadlineAt: () => 130_000 }));
  for (let n = 1; n <= 30; n++) assert.ok(f.call("submit", request(n)).passed);
  f.advance(10_000);
  for (let n = 31; n <= 150; n++) assert.ok(f.call("submit", request(n)).passed);
  f.advance(20_000);
  assert.equal(f.call("submit", request(151)).body.retry_after_seconds, 40);
  f.advance(40_000);
  assert.ok(f.call("submit", request(151)).passed);
});

test("時間差のある連打でも最古の有効ヒットが消える秒を返す", () => {
  const f = fixture();
  f.call("submit", request());
  f.advance(10_000);
  for (let n = 0; n < 9; n++) f.call("submit", request());
  f.advance(1);
  assert.equal(f.call("submit", request()).body.retry_after_seconds, 50);
  f.advance(49_999);
  assert.equal(f.call("submit", request()).passed, true);
  assert.equal(f.call("submit", request()).body.retry_after_seconds, 10);
});

test("受付キーはIP変更やop_id変更でも同じ操作、キー無しはop_idとIPで区別する", () => {
  const f = fixture();
  for (let n = 0; n < 10; n++) f.call("submit", request());
  assert.equal(f.call("submit", request(1, undefined, "192.0.2.2")).status, 429);
  const changedOp = request(); changedOp.get = () => "other-op";
  assert.equal(f.call("submit", changedOp).status, 429);
  const noKey = () => { const req = request(); req.body = { op_id: "legacy-op" }; req.get = () => undefined; return req; };
  for (let n = 0; n < 10; n++) assert.equal(f.call("submit", noKey()).passed, true);
  assert.equal(f.call("submit", noKey()).status, 429);
  const otherIp = noKey(); otherIp.ip = "192.0.2.2";
  assert.equal(f.call("submit", otherIp).passed, true);
});

function observedFixture() {
  const maps = [];
  class ObservedMap extends Map { constructor(...args) { super(...args); maps.push(this); } }
  const sandbox = { require, module: { exports: {} }, Map: ObservedMap };
  vm.runInNewContext(fs.readFileSync(require.resolve("../lib/entry-rate-limit"), "utf8"), sandbox);
  return { ...fixture(sandbox.module.exports.createEntryRateLimit), maps };
}

test("400相当の不正キーを個別操作として保存せず、IP枠だけを消費する", () => {
  const f = observedFixture();
  for (let n = 1; n <= 120; n++) {
    const req = request(n); req.body.receipt_key = "invalid-" + n;
    assert.equal(f.call("submit", req).passed, true);
  }
  assert.equal(f.call("submit", request(999)).status, 429);
  assert.equal(f.maps.reduce((total, map) => total + map.size, 0), 1);
});

test("キーはハッシュのみ保持し、boundedMap満杯でも既存の連打制限を追い出さずTTL掃除する", () => {
  const f = observedFixture();
  for (let n = 0; n < 10; n++) f.call("submit", request());
  let denied;
  for (let n = 2; n <= 4200; n++) {
    const result = f.call("submit", request(n, undefined, "synthetic-ip-" + n));
    if (result.status === 429) { denied = result; break; }
  }
  assert.equal(denied?.status, 429);
  assert.ok(f.maps.every(map => map.size <= 4096));
  assert.equal(f.call("submit", request()).status, 429);
  for (const map of f.maps) for (const key of map.keys()) assert.match(key, /^[a-f0-9]{64}$/);
  f.advance(60_000);
  assert.equal(f.call("submit", request(5000, undefined, "synthetic-new-ip")).passed, true);
  assert.ok(f.maps.every(map => map.size <= 1));
});

test("満杯でも掃除周期の隙間でTTLが来たキーは直ちに解放する", () => {
  const f = fixture();
  for (let n = 1; n <= 4096; n++) assert.equal(f.call("submit", request(n, undefined, "synthetic-ip-" + n)).passed, true);
  f.advance(59_999);
  assert.equal(f.call("submit", request(9999, undefined, "synthetic-new-ip")).body.retry_after_seconds, 1);
  f.advance(1);
  assert.equal(f.call("submit", request(9999, undefined, "synthetic-new-ip")).passed, true);
});
