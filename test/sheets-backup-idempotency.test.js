const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { create, HEADER } = require("../lib/sheets-backup");

// どのサービスにも登録しない使い捨て鍵。ネットワーク境界は全件模擬する。
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = JSON.stringify({ client_email: "synthetic@example.invalid", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });
const ENV = { GOOGLE_SA_KEY_FILE: "/synthetic/key.json", GOOGLE_SHEET_ID: "private-backup-only", GOOGLE_SHEET_TAB: "控え'専用" };
const NOW = Date.parse("2026-12-09T03:00:00.000Z");
const SECRET = "synthetic@example.invalid Bearer secret-token BEGIN PRIVATE KEY";
const ROWS = [
  ["新規", "2099-01-01", "s1", "架空大会", "架空団体", "単", "=1+1", "架空所属", "一般", 700, "受付", "あり"],
  ["新規", "2099-01-01", "s1", "架空大会", "架空団体", "複", "架空選手", "架空所属", null, 1000, "受付", "なし"],
];
const response = (body, status = 200, retryAfter) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: name => name.toLowerCase() === "retry-after" ? retryAfter || null : null },
  text: async () => JSON.stringify(body),
});

function google({ exists = true, m1 = "控えID", hook } = {}) {
  const state = { exists, rows: exists ? [[...HEADER, m1]] : [], calls: [], appends: [] };
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    const range = u.pathname.includes("/values/") ? decodeURIComponent(u.pathname.split("/values/")[1]).replace(/:append$/, "") : "";
    state.calls.push({ url: String(url), init, range });
    if (hook) {
      const result = await hook({ url: u, init, range, state });
      if (result !== undefined) return result;
    }
    if (u.origin === "https://oauth2.googleapis.com" && u.pathname === "/token") {
      return response({ access_token: "secret-token", expires_in: 3600 });
    }
    assert.equal(u.origin, "https://sheets.googleapis.com");
    assert.ok(u.pathname.startsWith("/v4/spreadsheets/private-backup-only"));
    if (u.pathname.endsWith(":batchUpdate")) {
      assert.equal(state.exists, false, "同時初期化でタブを二重作成しない");
      state.exists = true;
      return response({ replies: [{ addSheet: { properties: { title: ENV.GOOGLE_SHEET_TAB } } }] });
    }
    if (!range) return response({ sheets: state.exists ? [{ properties: { title: ENV.GOOGLE_SHEET_TAB } }] : [] });
    assert.ok(range.startsWith("'控え''専用'!"), "A1表記の引用符をエスケープする");
    if (init.method === "PUT") {
      assert.equal(u.searchParams.get("valueInputOption"), "RAW");
      const values = JSON.parse(init.body).values;
      if (range.endsWith("!M1")) {
        if (!state.rows.length) state.rows.push([]);
        state.rows[0][12] = values[0][0];
      } else {
        assert.ok(range.endsWith("!A1:M1"));
        state.rows[0] = values[0];
      }
      return response({ updatedRows: 1 });
    }
    if (u.pathname.endsWith(":append")) {
      assert.equal(u.searchParams.get("valueInputOption"), "RAW");
      const values = JSON.parse(init.body).values;
      state.appends.push(values);
      state.rows.push(...values);
      return response({ updates: { updatedRows: values.length } });
    }
    if (range.endsWith("!A1:L1")) {
      return response({ range, majorDimension: "ROWS", values: state.rows.slice(0, 1).map(row => row.slice(0, 12)) });
    }
    assert.ok(/!M(1:?(M)?|2:M)$/.test(range), "読み取りはヘッダとM列だけ");
    const start = range.endsWith("!M2:M") ? 1 : 0;
    const rows = range.endsWith("!M1") ? state.rows.slice(0, 1) : state.rows.slice(start);
    return response({ range, majorDimension: "ROWS", values: rows.map(row => row[12] == null ? [] : [row[12]]) });
  };
  return { state, make: (extra = {}) => create({ env: ENV, readFile: () => KEY, fetchFn, now: () => NOW, ...extra }) };
}

function safeFailure(result, code, status) {
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  assert.equal(result.status, status);
  assert.ok(!/synthetic@example|secret-token|PRIVATE KEY/.test(JSON.stringify(result)), "秘密や外部本文を返さない");
  assert.ok(Object.keys(result).every(k => ["ok", "error", "code", "status", "retry_at", "retry_after_seconds"].includes(k)));
}

test("応答消失後の再送はM列のIDで全行を省略する", async () => {
  let lost = true;
  const g = google({ hook: ({ url, init, state }) => {
    if (url.pathname.endsWith(":append") && lost) {
      lost = false;
      state.rows.push(...JSON.parse(init.body).values);
      throw new Error(SECRET);
    }
  } });
  const backup = g.make();
  safeFailure(await backup.append(ROWS, { deliveryId: "delivery-1" }), "connection", 0);
  assert.deepEqual(await backup.append(ROWS, { deliveryId: "delivery-1" }), { ok: true, count: 0, deduplicated: 2 });
  assert.equal(g.state.rows.length, 3);
  const normalized = ROWS[1].map(v => v == null ? "" : v);
  const hash = crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  assert.equal(g.state.rows[2][12], `控えID=delivery-1:1:${hash}`);
  assert.equal(g.state.rows[1][6], "=1+1");
  assert.equal(g.state.rows[2][8], "");
  assert.equal(ROWS[0].length, 12, "入力にID列を混入させない");
});

test("部分反映後の再作成でも元の行indexを保持し未反映行だけ追記する", async () => {
  let partial = true;
  const g = google({ hook: ({ url, init, state }) => {
    if (url.pathname.endsWith(":append") && partial) {
      partial = false;
      state.rows.push(JSON.parse(init.body).values[0]);
      return response({ error: { message: SECRET } }, 503);
    }
  } });
  safeFailure(await g.make().append(ROWS, { deliveryId: "delivery-2" }), "upstream", 503);
  assert.deepEqual(await g.make().append(ROWS, { deliveryId: "delivery-2" }), { ok: true, count: 1, deduplicated: 1 });
  assert.equal(g.state.rows.length, 3);
  assert.match(g.state.rows[2][12], /^控えID=delivery-2:1:[a-f0-9]{64}$/);
  assert.deepEqual(await g.make().append(ROWS, { deliveryId: "delivery-2" }), { ok: true, count: 0, deduplicated: 2 });
});

test("同じ内容でもdeliveryIdまたはpayloadが異なれば別の追記として扱う", async () => {
  const g = google();
  const b = g.make();
  assert.deepEqual(await b.append(ROWS, { deliveryId: "a" }), { ok: true, count: 2, deduplicated: 0 });
  assert.deepEqual(await b.append(ROWS, { deliveryId: "b" }), { ok: true, count: 2, deduplicated: 0 });
  const changed = ROWS.map(row => [...row]);
  changed[0][10] = "修正";
  assert.deepEqual(await b.append(changed, { deliveryId: "a" }), { ok: true, count: 1, deduplicated: 1 });
});

test("新規タブだけ13列ヘッダを作り、既存の空M1はM1だけを補う", async () => {
  const fresh = google({ exists: false });
  assert.equal((await fresh.make().append(ROWS, { deliveryId: "fresh" })).ok, true);
  assert.deepEqual(fresh.state.rows[0], [...HEADER, "控えID"]);
  const existing = google({ m1: "" });
  assert.equal((await existing.make().append(ROWS, { deliveryId: "existing" })).ok, true);
  assert.deepEqual(existing.state.rows[0], [...HEADER, "控えID"]);
  const puts = existing.state.calls.filter(c => c.init.method === "PUT");
  assert.equal(puts.length, 1);
  assert.ok(puts[0].range.endsWith("!M1"));
});

test("タブ作成後のヘッダ書込失敗は、同じインスタンスでも再作成後でも設定エラーで停止する", async () => {
  const g = google({ exists: false, hook: ({ init, range }) => {
    if (init.method === "PUT" && range.endsWith("!A1:M1")) throw new Error(SECRET);
  } });
  const b = g.make();
  safeFailure(await b.append(ROWS, { deliveryId: "header-lost" }), "connection", 0);
  assert.equal(g.state.exists, true);
  assert.deepEqual(g.state.rows, []);
  const afterFailure = g.state.calls.length;
  safeFailure(await b.append(ROWS, { deliveryId: "header-lost" }), "configuration", 0);
  safeFailure(await g.make().append(ROWS, { deliveryId: "header-lost" }), "configuration", 0);
  assert.equal(g.state.calls.filter(c => c.url.includes(":batchUpdate")).length, 1);
  assert.equal(g.state.calls.slice(afterFailure).some(c => c.range.includes("!M") || c.init.method === "PUT" || c.url.includes(":append")), false);
  assert.deepEqual(g.state.rows, [], "空のA:LやM1を自動修復しない");
});

test("タブ作成の応答だけ失っても空ヘッダにはM列を足さず設定エラーにする", async () => {
  let lost = true;
  const g = google({ exists: false, hook: ({ url, state }) => {
    if (url.pathname.endsWith(":batchUpdate") && lost) {
      lost = false;
      state.exists = true;
      throw new Error(SECRET);
    }
  } });
  safeFailure(await g.make().append(ROWS, { deliveryId: "tab-lost" }), "connection", 0);
  safeFailure(await g.make().append(ROWS, { deliveryId: "tab-lost" }), "configuration", 0);
  assert.equal(g.state.calls.filter(c => c.url.includes(":batchUpdate")).length, 1);
  assert.equal(g.state.calls.some(c => c.init.method === "PUT" || c.url.includes(":append") || c.range.includes("!M")), false);
});

for (const [label, heading] of [
  ["空欄", []], ["末尾欠損", HEADER.slice(0, 11)],
  ["先頭空欄", ["", ...HEADER.slice(1)]],
  ["別用途", [SECRET, ...HEADER.slice(1)]],
  ["列順違い", [HEADER[1], HEADER[0], ...HEADER.slice(2)]],
  ["見た目が同じ数式", ['="種別"', ...HEADER.slice(1)]],
]) {
  test(`A:Lヘッダの${label}は上書きせずM列検査前に拒否する`, async () => {
    const g = google({ m1: "" });
    g.state.rows[0] = [...heading];
    safeFailure(await g.make().append(ROWS, { deliveryId: "invalid-header" }), "configuration", 0);
    assert.deepEqual(g.state.rows[0], heading);
    assert.equal(g.state.calls.some(c => c.init.method === "PUT" || c.url.includes(":append") || c.range.includes("!M")), false);
    const read = g.state.calls.find(c => c.range.endsWith("!A1:L1"));
    assert.ok(read);
    assert.equal(new URL(read.url).searchParams.get("valueRenderOption"), "FORMULA");
  });
}

for (const [label, body] of [
  ["値なし", {}], ["配列でない値", { values: SECRET }],
  ["配列でない行", { values: [null] }], ["複数行", { values: [HEADER, HEADER] }],
]) {
  test(`ヘッダ取得の${label}も設定エラーにして追記を止める`, async () => {
    const g = google({ hook: ({ range }) => range.endsWith("!A1:L1") ? response(body) : undefined });
    safeFailure(await g.make().append(ROWS, { deliveryId: "malformed-header" }), "configuration", 0);
    assert.equal(g.state.calls.some(c => c.init.method === "PUT" || c.url.includes(":append") || c.range.includes("!M")), false);
  });
}

test("A:Lヘッダも毎回検査し、成功後の変更を重複排除の成功と誤認しない", async () => {
  const g = google();
  const b = g.make();
  await b.append(ROWS, { deliveryId: "header-changed" });
  g.state.rows[0][0] = SECRET;
  const beforeRetry = g.state.calls.length;
  safeFailure(await b.append(ROWS, { deliveryId: "header-changed" }), "configuration", 0);
  assert.equal(g.state.appends.length, 1);
  assert.equal(g.state.calls.slice(beforeRetry).some(c => c.range.includes("!M")), false);
});

test("ヘッダ取得の503は設定エラーと混同せず一時障害と再試行日時を返す", async () => {
  const g = google({ hook: ({ range }) => range.endsWith("!A1:L1") ? response({ error: SECRET }, 503, "30") : undefined });
  const result = await g.make().append(ROWS, { deliveryId: "header-unavailable" });
  safeFailure(result, "upstream", 503);
  assert.equal(result.retry_at, "2026-12-09T03:00:30.000Z");
  assert.equal(g.state.calls.some(c => c.init.method === "PUT" || c.url.includes(":append") || c.range.includes("!M")), false);
});

test("ヘッダ自体は書込済みで応答だけ消失した場合は再検査して追記できる", async () => {
  let lost = true;
  const g = google({ exists: false, hook: ({ init, range, state }) => {
    if (init.method === "PUT" && range.endsWith("!A1:M1") && lost) {
      lost = false;
      state.rows[0] = JSON.parse(init.body).values[0];
      throw new Error(SECRET);
    }
  } });
  safeFailure(await g.make().append(ROWS, { deliveryId: "header-written" }), "connection", 0);
  assert.deepEqual(await g.make().append(ROWS, { deliveryId: "header-written" }), { ok: true, count: 2, deduplicated: 0 });
  assert.equal(g.state.calls.filter(c => c.init.method === "PUT").length, 1);
  assert.deepEqual(g.state.rows[0], [...HEADER, "控えID"]);
});

test("別用途のM1は上書きもデータ追記もせず設定エラーにする", async () => {
  const g = google({ m1: SECRET });
  safeFailure(await g.make().append(ROWS, { deliveryId: "blocked" }), "configuration", 0);
  assert.equal(g.state.appends.length, 0);
  assert.equal(g.state.rows[0][12], SECRET);
  assert.equal(g.state.calls.some(c => c.init.method === "PUT"), false);
});

test("同時呼出しの認証とタブ作成はそれぞれ1回に集約する", async () => {
  const g = google({ exists: false });
  const b = g.make();
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => b.append(ROWS, { deliveryId: `parallel-${i}` })));
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.equal(g.state.calls.filter(c => c.url.startsWith("https://oauth2.googleapis.com/")).length, 1);
  assert.equal(g.state.calls.filter(c => c.url.includes(":batchUpdate")).length, 1);
  assert.equal(g.state.rows.filter(r => r[0] === HEADER[0]).length, 1);
});

test("同じ配送を逐次処理する前提で、各append前にM列を読み直す", async () => {
  const g = google();
  const b = g.make();
  await b.append(ROWS, { deliveryId: "serial" });
  await b.append(ROWS, { deliveryId: "serial" });
  assert.equal(g.state.appends.length, 1);
  assert.equal(g.state.rows.length, 3);
});

test("初回の成功後でもM1が別用途に変わったら次の配送を拒否する", async () => {
  const g = google();
  const b = g.make();
  await b.append(ROWS, { deliveryId: "before" });
  g.state.rows[0][12] = SECRET;
  safeFailure(await b.append(ROWS, { deliveryId: "after" }), "configuration", 0);
  assert.equal(g.state.appends.length, 1);
});

test("空に見える数式のM1も上書きせず拒否する", async () => {
  const g = google({ m1: '=""', hook: ({ url, range }) => {
    if (range.endsWith("!M1:M") && url.searchParams.get("valueRenderOption") !== "FORMULA") return response({ values: [[""]] });
  } });
  safeFailure(await g.make().append(ROWS, { deliveryId: "formula" }), "configuration", 0);
  assert.equal(g.state.rows[0][12], '=""');
  assert.equal(g.state.appends.length, 0);
});

test("成功応答本文の受信切断後も再作成して重複を抑止する", async () => {
  let lost = true;
  const g = google({ hook: ({ url, init, state }) => {
    if (url.pathname.endsWith(":append") && lost) {
      lost = false;
      state.rows.push(...JSON.parse(init.body).values);
      return { ...response({}), text: async () => { throw new Error(SECRET); } };
    }
  } });
  safeFailure(await g.make().append(ROWS, { deliveryId: "body-lost" }), "connection", 200);
  assert.deepEqual(await g.make().append(ROWS, { deliveryId: "body-lost" }), { ok: true, count: 0, deduplicated: 2 });
  assert.equal(g.state.rows.length, 3);
});

test("認証失敗で集約promiseが残らず同じインスタンスで再試行できる", async () => {
  let fail = true;
  const g = google({ exists: false, hook: ({ url }) => {
    if (url.origin === "https://oauth2.googleapis.com" && fail) {
      fail = false;
      return response({ error: SECRET }, 429, "30");
    }
  } });
  const b = g.make();
  const failed = await b.append(ROWS, { deliveryId: "recover" });
  safeFailure(failed, "rate_limit", 429);
  assert.equal(failed.retry_at, "2026-12-09T03:00:30.000Z");
  assert.deepEqual(await b.append(ROWS, { deliveryId: "recover" }), { ok: true, count: 2, deduplicated: 0 });
  assert.equal(g.state.calls.filter(c => c.url.includes(":batchUpdate")).length, 1);
});

test("タブ情報取得の失敗後は再取得し初期化を再開する", async () => {
  let fail = true;
  const g = google({ exists: false, hook: ({ url }) => {
    if (url.searchParams.has("fields") && fail) {
      fail = false;
      throw new Error(SECRET);
    }
  } });
  const b = g.make();
  safeFailure(await b.append(ROWS, { deliveryId: "recover-tab" }), "connection", 0);
  assert.deepEqual(await b.append(ROWS, { deliveryId: "recover-tab" }), { ok: true, count: 2, deduplicated: 0 });
  assert.equal(g.state.calls.filter(c => c.url.includes(":batchUpdate")).length, 1);
});

test("タブ初期化後のtoken期限切れも同時更新を1回に集約する", async () => {
  let clock = NOW;
  const g = google();
  const b = g.make({ now: () => clock });
  assert.equal((await b.append(ROWS, { deliveryId: "warmup" })).ok, true);
  clock += 3_600_000;
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => b.append(ROWS, { deliveryId: `renew-${i}` })));
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.equal(g.state.calls.filter(c => c.url.startsWith("https://oauth2.googleapis.com/")).length, 2);
});

test("M列取得の形が不正なら未反映と決めつけず追記を止める", async () => {
  const g = google({ hook: ({ range }) => range.endsWith("!M1:M") ? response({ values: SECRET }) : undefined });
  safeFailure(await g.make().append(ROWS, { deliveryId: "bad-column" }), "unknown", 200);
  assert.equal(g.state.appends.length, 0);
});

test("401後の再試行だけは認証tokenを取り直す", async () => {
  let fail = true;
  const g = google({ hook: ({ url }) => {
    if (url.pathname.endsWith(":append") && fail) {
      fail = false;
      return response({ error: SECRET }, 401);
    }
  } });
  const b = g.make();
  safeFailure(await b.append(ROWS, { deliveryId: "refresh" }), "auth", 401);
  assert.deepEqual(await b.append(ROWS, { deliveryId: "refresh" }), { ok: true, count: 2, deduplicated: 0 });
  assert.equal(g.state.calls.filter(c => c.url.startsWith("https://oauth2.googleapis.com/")).length, 2);
});

for (const [status, code] of [[401, "auth"], [403, "permission"], [429, "rate_limit"], [500, "upstream"], [503, "upstream"], [418, "unknown"]]) {
  test(`HTTP ${status}は本文を読まず固定分類${code}を返す`, async () => {
    let bodyRead = false;
    const g = google({ hook: ({ url }) => {
      if (url.pathname.endsWith(":append")) return {
        ...response({ error: { message: SECRET, code: SECRET } }, status),
        text: async () => { bodyRead = true; throw new Error(SECRET); },
      };
    } });
    const result = await g.make().append(ROWS, { deliveryId: "error" });
    safeFailure(result, code, status);
    assert.equal(bodyRead, false);
    assert.equal(result.retry_at, undefined);
  });
}

for (const [header, seconds] of [["30", 30], ["Wed, 09 Dec 2026 03:01:00 GMT", 60], ["Wednesday, 09-Dec-26 03:01:00 GMT", 60], ["Wed Dec  9 03:01:00 2026", 60], ["Wed, 09 Dec 2026 02:00:00 GMT", 0], ["0", 0]]) {
  test(`Retry-After ${header}をUTC再試行日時に変換する`, async () => {
    const g = google({ hook: ({ url }) => url.pathname.endsWith(":append") ? response({ error: SECRET }, 429, header) : undefined });
    const result = await g.make().append(ROWS, { deliveryId: "retry" });
    safeFailure(result, "rate_limit", 429);
    assert.equal(result.retry_after_seconds, seconds);
    assert.equal(result.retry_at, new Date(NOW + seconds * 1000).toISOString());
  });
}

for (const header of [SECRET, "-1", "1.5", "Infinity", "9".repeat(100)]) {
  test(`不正なRetry-After ${header.slice(0, 12)}は返却しない`, async () => {
    const g = google({ hook: ({ url }) => url.pathname.endsWith(":append") ? response({ error: SECRET }, 503, header) : undefined });
    const result = await g.make().append(ROWS, { deliveryId: "retry" });
    safeFailure(result, "upstream", 503);
    assert.equal(result.retry_at, undefined);
    assert.equal(result.retry_after_seconds, undefined);
  });
}

test("キーの読込・署名・未知の応答の失敗でも機密を返さない", async () => {
  const g = google();
  for (const readFile of [() => { throw new Error(SECRET); }, () => SECRET, () => JSON.stringify({ client_email: SECRET, private_key: SECRET })]) {
    safeFailure(await g.make({ readFile }).append(ROWS, { deliveryId: "bad-key" }), "configuration", 0);
  }
  const malformed = google({ hook: ({ url }) => url.pathname.endsWith(":append") ? { ...response({}), text: async () => SECRET } : undefined });
  safeFailure(await malformed.make().append(ROWS, { deliveryId: "bad-response" }), "unknown", 200);
});

test("認証APIの400も本文を返さず認証エラーに分類する", async () => {
  const g = google({ hook: ({ url }) => url.origin === "https://oauth2.googleapis.com" ? response({ error: "invalid_grant", error_description: SECRET }, 400) : undefined });
  safeFailure(await g.make().append(ROWS, { deliveryId: "auth" }), "auth", 400);
});

test("無効なIDや13列入力はGoogle呼出し前に拒否する", async () => {
  const g = google();
  const b = g.make();
  for (const deliveryId of ["", null, 42, "bad:id"]) {
    safeFailure(await b.append(ROWS, { deliveryId }), "configuration", 0);
  }
  safeFailure(await b.append([[...ROWS[0], "already-M"]], { deliveryId: "bad-columns" }), "configuration", 0);
  assert.equal(g.state.calls.length, 0);
});

test("deliveryId無しは12列・既存の成功形のままM列を読み書きしない", async () => {
  const g = google();
  assert.deepEqual(await g.make().append(ROWS), { ok: true, count: 2 });
  assert.ok(g.state.appends[0].every(row => row.length === 12));
  assert.equal(g.state.calls.some(c => c.range.includes("!M")), false);
  assert.equal(g.state.calls.some(c => c.range.endsWith("!A1:L1")), false);
  assert.equal(HEADER.length, 12);
  assert.deepEqual(await g.make().append([], { deliveryId: "empty" }), { ok: true, count: 0, deduplicated: 0 });
});

test("IDなしで作った12列タブはそのままID付き送信へ移行できる", async () => {
  const g = google({ exists: false });
  const b = g.make();
  assert.deepEqual(await b.append(ROWS), { ok: true, count: 2 });
  assert.deepEqual(g.state.rows[0], HEADER);
  assert.equal(g.state.calls.some(c => c.range.endsWith("!A1:L1")), false);
  assert.deepEqual(await b.append(ROWS, { deliveryId: "upgrade" }), { ok: true, count: 2, deduplicated: 0 });
  assert.deepEqual(g.state.rows[0], [...HEADER, "控えID"]);
});

test("未設定時もdeliveryId付きだけは分類とstatusを返す", async () => {
  const b = create({ env: {}, fetchFn: async () => { throw new Error("呼出禁止"); } });
  safeFailure(await b.append(ROWS, { deliveryId: "disabled" }), "configuration", 0);
  assert.deepEqual(await b.append(ROWS), { ok: false, error: "未設定" });
});
