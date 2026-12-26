// 画面に適用するブラウザーの実行制限を検証する。別名URLで開いた場合も実配信の内容と照合する。
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { once } = require("node:events");

Object.assign(process.env, { DB_PATH: ":memory:", NODE_ENV: "test", KTTA_APP_MODE: "full", ADMIN_KEY: "" });
const { app } = require("../server");
const db = require("../db");
let server, origin, tid;
before(async () => {
  tid = db.createTournament({ name: "合成大会", date: "2099-08-01", entries_open: 1 }).id;
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => new Promise(resolve => server.close(resolve)));

async function read(path) {
  const res = await fetch(origin + path, { redirect: "error" });
  assert.equal(res.status, 200, path);
  const directives = Object.fromEntries(res.headers.get("content-security-policy").split("; ").map(d => {
    const [name, ...values] = d.split(/\s+/);
    return [name, values];
  }));
  return { directives, html: await res.text() };
}
const hash = text => "'sha256-" + createHash("sha256").update(text.replace(/\r\n?/g, "\n")).digest("base64") + "'";
function scripts(html) {
  return [...html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
}
function eventAttributes(html) {
  const markup = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  return [...markup.matchAll(/\son\w+="([^"]+)"/gi)].map(m => m[1]);
}

test("各画面の実配信バイトと実行許可が一致し、静的配信・別名URLでも同じ制限を受ける", async () => {
  for (const path of ["/admin", "/admin/index.html", "/admin/desk", "/admin/historical-results.html", "/admin/kushiro.html",
    "/viewer", "/viewer/index.html", "/viewer/players", "/viewer/live/", "/viewer/live/index.html"]) {
    const { directives: d, html } = await read(path);
    const blocks = scripts(html);
    if (path === "/admin/kushiro.html") {
      assert.equal(blocks.length, 0);
      assert.deepEqual(d["script-src-elem"], ["'self'"]);
      assert.deepEqual(d["script-src-attr"], ["'none'"]);
      assert.match(html,/id="league"/);
    } else {
      assert.equal(blocks.length, 1, path);
      assert.ok(d["script-src-elem"].includes(hash(blocks[0])), path);
    }
    assert.ok(!d["script-src-elem"].includes("'unsafe-inline'"), path);
    assert.ok(d["script-src-elem"].includes("'self'"), path);
    assert.deepEqual(d["object-src"], ["'none'"]);
    assert.deepEqual(d["base-uri"], ["'none'"]);
    assert.deepEqual(d["frame-ancestors"], ["'self'"]);
    if (path.includes("historical-results")) assert.deepEqual(d["script-src-attr"], ["'none'"]);
    else if (path.startsWith("/admin")) {
      assert.ok(!d["script-src-attr"].includes("'unsafe-inline'"));
      for (const value of eventAttributes(html)) assert.ok(d["script-src-attr"].includes(hash(value)), value);
    }
    else {
      const allowed = new Set(eventAttributes(html).map(hash));
      if (!path.includes("/live")) allowed.add(hash("window.print()"));
      assert.deepEqual(new Set(d["script-src-attr"]), new Set(["'unsafe-hashes'", ...allowed]), path);
    }
  }
});

test("管理画面のCSPは合成大会の名簿・受付名簿・領収書の固定コードを許可する", async () => {
  const { directives } = await read("/admin");
  for (const report of ["roster.html", "reception.html?layout=matrix", "reception.html?layout=table", "receipt-print.html"]) {
    const { html } = await read("/api/tournaments/" + tid + "/" + report);
    const blocks = scripts(html);
    assert.equal(blocks.length, 1);
    assert.ok(directives["script-src-elem"].includes(hash(blocks[0])), report);
    for (const value of eventAttributes(html)) assert.ok(directives["script-src-attr"].includes(hash(value)), value);
    if (report === "receipt-print.html") {
      assert.match(html, /id="sheets" data-receipt="/);
      assert.ok(!blocks[0].includes(tid));
    }
  }
});

test("申込フォームは画面用ハッシュに置き換わらず、応答ごとのnonceで動く", async () => {
  const nonces = new Set();
  for (let i = 0; i < 2; i++) {
    const { directives: d, html } = await read("/entry/" + tid);
    const nonce = /<script nonce="([^"]+)"/.exec(html)?.[1];
    assert.ok(nonce);
    assert.ok(d["script-src"].includes("'nonce-" + nonce + "'"));
    assert.ok(!d["script-src"].includes("'unsafe-inline'"));
    assert.deepEqual(d["default-src"], ["'none'"]);
    assert.equal(d["script-src-elem"], undefined);
    nonces.add(nonce);
  }
  assert.equal(nonces.size, 2);
});

test("管理・観戦・申込・監視の応答で実装名を伏せ、対戦票の自サイト撮影だけを許可する", async () => {
  for (const path of ["/admin", "/viewer", "/entry/" + tid, "/api/health"]) {
    const res = await fetch(origin + path, { redirect: "error" });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.has("x-powered-by"), false, path);
    assert.equal(res.headers.get("permissions-policy"), "camera=(self), microphone=(), geolocation=(), payment=()", path);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    if (path === "/api/health") assert.match(res.headers.get("cache-control"), /no-store/);
    await res.arrayBuffer();
  }
});

test("本文の入力エラーと事前確認の応答も保存を禁止し、送信本文を返さない", async () => {
  for (const [method, type, status] of [
    ["POST", "application/json", 400],
    ["POST", "application/json; charset=iso-8859-1", 415],
    ["OPTIONS", "application/json", 403],
  ]) {
    const res = await fetch(origin + "/api/health", {
      method, headers: { "Content-Type": type },
      body: method === "POST" ? '{"synthetic_input":' : undefined,
    });
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-dns-prefetch-control"), "off");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(res.headers.has("content-security-policy"));
    assert.doesNotMatch(await res.text(), /synthetic_input|SyntaxError|stack/);
  }
});
