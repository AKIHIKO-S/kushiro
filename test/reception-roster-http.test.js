// 受付で使う確定名簿のExcelをHTTP経由で検証する。閲覧権限、保存禁止、印刷版との集計一致が対象。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const XLSX = require("xlsx-js-style");
process.env.DB_PATH = ":memory:";
process.env.ADMIN_KEY = "roster-http-fixture";
process.env.KTTA_APP_MODE = "entry";
const db = require("../db");
const { app } = require("../server");
const t = db.createTournament({ name: "架空名簿大会", date: "2099-05-04" });
db.createEntrant({ tournament_id: t.id, name: "架空 出場者", team: "見本クラブ", event: "男子シングルス", fee: 700, status: "confirmed" });
db.createEntrant({ tournament_id: t.id, name: "架空 保留", team: "見本クラブ", event: "男子シングルス", fee: 700, status: "pending" });

test("名簿Excelは管理者限定・保存禁止で、印刷版と確定名簿・金額が一致する", async ctx => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  ctx.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/tournaments/`;
  const request = (path, auth = true, method = "GET") => fetch(base + path, { method,
    headers: auth ? { "X-Admin-Key": process.env.ADMIN_KEY } : {} });
  assert.equal((await request(t.id + "/reception.xlsx", false)).status, 401);
  assert.equal((await request("missing/reception.xlsx")).status, 404);
  assert.equal((await request(t.id + "/reception.xlsx", true, "HEAD")).status, 200);
  const response = await request(t.id + "/reception.xlsx");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.match(response.headers.get("Content-Type"), /spreadsheetml/);
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()), { type: "buffer" });
  assert.equal(book.Sheets["受付名簿"].C5.v, "架空 出場者");
  assert.equal(book.Sheets["チーム別参加費"].D5.v, 700);
  assert.ok(!JSON.stringify(book).includes("架空 保留"));
  const html = await (await request(t.id + "/reception.html")).text();
  assert.match(html, /架空 出場者/);
  assert.match(html, /選手別<br>参加費計/);
  assert.match(html, /700円/);
  assert.doesNotMatch(html, /架空 保留/);
});
