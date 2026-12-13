// JTTA Park登録の紐づけ: 保存規則・一括取込・公開側へ出ないこと・マージ・履歴・印刷項目。
// ポートを開かずに app を直接呼ぶ。データはすべて合成(実在の選手・実在のJTTA IDは使わない)。
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { Duplex } = require("stream");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-jtta-"));
const ADMIN = "jtta-admin-key-0123456789abcdef";
const OWNER = "jtta-owner-key-0123456789abcdef";
Object.assign(process.env, {
  DB_PATH: path.join(dir, "t.db"), SNAPSHOT_DIR: path.join(dir, "snap"), SEAL_DIR: path.join(dir, "fixture-images"),
  NODE_ENV: "test", ADMIN_KEY: ADMIN, OWNER_KEY: OWNER, KTTA_APP_MODE: "full", ALLOW_LEGACY_KEY_HEADERS: "1", PUBLIC_VIEW_DEFAULT: "0",
});
const db = require("../db.js");
const { app } = require("../server.js");

// 公開側に出てはいけない合成の印(実在しない文字列)
const MARK_ID = "ZZJT-90210";
const MARK_NAME = "秘登録氏名", MARK_FURI = "ひとうろくふりがな";
const NAME = "検査用氏名", TEAM = "検査用クラブ";
const p1 = db.createPlayer({ name: NAME + " 一郎", furigana: "けんさ いちろう", team: TEAM, gender: "male" });
const p2 = db.createPlayer({ name: NAME + " 二郎", furigana: "けんさ じろう", team: TEAM, gender: "male" });
const p3 = db.createPlayer({ name: NAME + " 三郎", furigana: "けんさ さぶろう", team: TEAM, gender: "male" });
// 同名・同ふりがなの2名(要選択の検査用)
const t1 = db.createPlayer({ name: "同姓 同名", furigana: "どうせい どうめい", team: "検査用クラブA", gender: "male" });
const t2 = db.createPlayer({ name: "同姓 同名", furigana: "どうせい どうめい", team: "検査用クラブB", gender: "male" });
const tour = db.createTournament({ name: "架空の大会", date: "2027-01-10", venue: "架空会場" });
db.updateTournament(tour.id, { public_view_enabled: 1, entries_open: 1, status: "ongoing" });
db.createMatch({ tournament_id: tour.id, event: "男子シングルス", round: "1回戦", winner_id: p1.id, winner_name: p1.name, loser_id: p2.id, loser_name: p2.name, winner_sets: 3, loser_sets: 1, status: "completed" });

function call(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    const socket = new Duplex({ read() {}, write(c, e, cb) { chunks.push(Buffer.from(c)); cb(); } });
    socket.remoteAddress = "203.0.113.7";
    const req = new http.IncomingMessage(socket);
    const raw = body === undefined ? null : Buffer.from(JSON.stringify(body));
    Object.assign(req, { method, url, headers: { host: "ktta.test", ...(raw ? { "content-type": "application/json", "content-length": String(raw.length) } : {}), ...headers } });
    req.complete = true;   // 本物のサーバーと同じく『受信完了』にしておく(本文を読み終えた時に接続を壊さない)
    if (raw) req.push(raw);
    req.push(null);
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8"), headers: res.getHeaders() });
    };
    res.on("finish", done);
    timer = setTimeout(done, 15000);
    app(req, res);
  });
}
const json = r => JSON.parse(r.text.slice(r.text.indexOf("\r\n\r\n") + 4));
const asAdmin = { "x-admin-key": ADMIN };
const asOwner = { "x-admin-key": ADMIN, "x-owner-key": OWNER };
const put = (id, body, headers = asAdmin) => call("PUT", "/api/players/" + id + "/jtta", { headers, body });

test("行が無い選手は未確認。IDだけでは確認済みにならない", async () => {
  const none = json(await call("GET", "/api/players/" + p1.id + "/jtta", { headers: asAdmin }));
  assert.deepStrictEqual(none.jtta, { jtta_id: "", jtta_name: "", jtta_furigana: "", verified: false, verified_at: "", verified_by: "" });
  const r = await put(p1.id, { jtta_id: MARK_ID, jtta_name: MARK_NAME, jtta_furigana: MARK_FURI });
  assert.strictEqual(r.status, 200);
  const j = json(r).jtta;
  assert.strictEqual(j.jtta_id, MARK_ID);
  assert.strictEqual(j.verified, false);
  assert.strictEqual(j.verified_at, "");
});

test("IDの整形は空白除去と全角数字の半角化だけ。書式の検証はしない", async () => {
  const r = json(await put(p2.id, { jtta_id: "  ＡＢ１２３-ｘ  " }));
  assert.strictEqual(r.jtta.jtta_id, "ＡＢ123-ｘ");   // 全角英字は触らない
  const r2 = json(await put(p2.id, { jtta_id: "９９００" }));
  assert.strictEqual(r2.jtta.jtta_id, "9900");
  assert.strictEqual((await put(p2.id, { jtta_id: "x".repeat(65) })).status, 400);
});

test("確認済みにすると確認日・確認者が自動で付く。IDを消すとチェックも外れる", async () => {
  const bad = await put(p3.id, { verified: true });
  assert.strictEqual(bad.status, 400, "IDが無いまま確認済みにはできない");
  const ok = json(await put(p1.id, { verified: true }));
  assert.strictEqual(ok.jtta.verified, true);
  assert.match(ok.jtta.verified_at, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(ok.jtta.verified_by.length > 0);
  const kept = json(await put(p1.id, { jtta_name: MARK_NAME + "2" }));
  assert.strictEqual(kept.jtta.verified, true, "氏名の直しだけでは確認済みは外れない");
  assert.strictEqual(kept.jtta.verified_at, ok.jtta.verified_at);
  const cleared = json(await put(p1.id, { jtta_id: "" }));
  assert.strictEqual(cleared.jtta.verified, false);
  assert.strictEqual(cleared.jtta.verified_at, "");
  assert.strictEqual(cleared.jtta.verified_by, "");
  // 外した状態からIDを入れ直しても、確認済みには戻らない
  const again = json(await put(p1.id, { jtta_id: MARK_ID }));
  assert.strictEqual(again.jtta.verified, false);
});

test("同じIDを別の選手が使うと警告する(保存はできる)", async () => {
  const r = json(await put(p3.id, { jtta_id: MARK_ID.toLowerCase() }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.warnings.length, 1);
  assert.strictEqual(r.warnings[0].type, "duplicate_id");
  assert.ok(r.warnings[0].players.some(p => p.id === p1.id));
});

test("変化が無い保存は何も書かない(更新日・履歴を汚さない)", async () => {
  const before = db.playerJtta.get(p1.id);
  const r = json(await put(p1.id, { jtta_id: MARK_ID }));
  assert.strictEqual(r.changed, false);
  assert.deepStrictEqual(db.playerJtta.get(p1.id), before);
});

test("一覧用の要約は選手IDだけを返し、JTTA IDを含まない", async () => {
  await put(p2.id, { jtta_id: "9900", verified: true });
  const r = await call("GET", "/api/players/jtta-summary", { headers: asAdmin });
  const j = json(r);
  assert.ok(j.verified.includes(p2.id));
  assert.ok(!j.verified.includes(p1.id));
  assert.ok(j.linked.includes(p1.id));
  assert.ok(!r.text.includes(MARK_ID) && !r.text.includes("9900"));
  assert.match(String(r.headers["cache-control"]), /no-store/);
});

test("管理者以外は読み書きできない", async () => {
  for (const [m, u, b] of [["GET", "/api/players/" + p1.id + "/jtta"], ["PUT", "/api/players/" + p1.id + "/jtta", { jtta_id: "x" }],
    ["GET", "/api/players/jtta-summary"], ["POST", "/api/players/jtta/import", { rows: [{}], dry_run: true }]]) {
    const r = await call(m, u, { body: b });
    assert.ok([401, 403].includes(r.status), m + " " + u + " は " + r.status);
  }
  // 一括取込は一般の運営ではなくオーナーだけ
  const r = await call("POST", "/api/players/jtta/import", { headers: asAdmin, body: { rows: [{ name: "a", furigana: "b", jtta_id: "1" }], dry_run: true } });
  assert.ok([401, 403].includes(r.status));
});

test("一括取込: 氏名とふりがなの両方が一致した選手だけを3区分に分ける", async () => {
  const rows = [
    { name: p3.name, furigana: "けんさ さぶろう", jtta_id: "７７０１" },      // 一致(全角数字は半角へ)
    { name: "同姓同名", furigana: "ドウセイ ドウメイ", jtta_id: "7702" },    // 同名複数(カナ・空白差は吸収)
    { name: p3.name, furigana: "ちがう ふりがな", jtta_id: "7703" },         // ふりがなが違えば未紐づけ
    { name: "存在しない人", furigana: "そんざい しない", jtta_id: "7704" },
    { name: "", furigana: "", jtta_id: "7705" },
  ];
  const r = await call("POST", "/api/players/jtta/import", { headers: asOwner, body: { rows, dry_run: true } });
  assert.strictEqual(r.status, 200);
  const j = json(r);
  assert.deepStrictEqual(j.rows.map(x => x.status), ["match", "multiple", "none", "none", "invalid"]);
  assert.strictEqual(j.rows[0].jtta_id, "7701");
  assert.strictEqual(j.rows[0].player.id, p3.id);
  assert.strictEqual(j.rows[1].candidates.length, 2);
  assert.deepStrictEqual(j.counts, { match: 1, multiple: 1, none: 2, invalid: 1 });
  // プレビューでは何も書かない
  assert.strictEqual(db.playerJtta.get(t1.id).jtta_id, "");
});

// 自動バックアップは本番と同じく適用の前に取る。ここでは作成を即時に済ませ、適用の動作だけを見る。
let snapshots = 0;
db.createSnapshot = async () => { snapshots++; return { name: "fixture-snapshot" }; };

test("一括取込の適用: 要選択は選んだ行だけ紐づけ、取込だけでは確認済みにしない。2回目は変化なし(冪等)", async () => {
  const rows = [
    { name: p3.name, furigana: "けんさ さぶろう", jtta_id: "7701" },
    { name: "同姓 同名", furigana: "どうせい どうめい", jtta_id: "7702" },
    { name: "存在しない人", furigana: "そんざい しない", jtta_id: "7704" },
  ];
  const body = { rows, choices: { 1: t2.id } };
  const first = json(await call("POST", "/api/players/jtta/import", { headers: asOwner, body }));
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.applied, 2);
  assert.strictEqual(first.backup, "fixture-snapshot", "適用の前に自動バックアップを取り、名前を返す");
  assert.strictEqual(snapshots, 1);
  assert.strictEqual(first.unmatched, 1);
  assert.strictEqual(db.playerJtta.get(p3.id).jtta_id, "7701");
  assert.strictEqual(db.playerJtta.get(p3.id).verified, false);
  assert.strictEqual(db.playerJtta.get(t2.id).jtta_id, "7702");
  assert.strictEqual(db.playerJtta.get(t1.id).jtta_id, "", "選ばなかった同名の選手には付けない");
  const second = json(await call("POST", "/api/players/jtta/import", { headers: asOwner, body }));
  assert.strictEqual(second.applied, 0);
  assert.strictEqual(second.unchanged, 2);
  // 選択が無い要選択行は飛ばす
  const skipped = json(await call("POST", "/api/players/jtta/import", { headers: asOwner, body: { rows: [rows[1]], choices: {} } }));
  assert.strictEqual(skipped.skipped_multiple, 1);
  assert.strictEqual(skipped.applied, 0);
  // 取込先に別の選手IDを送っても、候補以外は受け付けない
  const forged = json(await call("POST", "/api/players/jtta/import", { headers: asOwner, body: { rows: [rows[1]], choices: { 0: p1.id } } }));
  assert.strictEqual(forged.applied, 0);
  // 「確認済みにする」を明示したときだけ確認済みになる
  const marked = json(await call("POST", "/api/players/jtta/import", { headers: asOwner, body: { rows: [rows[0]], mark_verified: true } }));
  assert.strictEqual(marked.applied, 1);
  assert.strictEqual(db.playerJtta.get(p3.id).verified, true);
});

test("同じ選手に2行あると先の行だけを使い、行数の上限を守る", async () => {
  const r = json(await call("POST", "/api/players/jtta/import", { headers: asOwner, body: { dry_run: true, rows: [
    { name: p2.name, furigana: "けんさ じろう", jtta_id: "1" }, { name: p2.name, furigana: "けんさ じろう", jtta_id: "2" }] } }));
  assert.deepStrictEqual(r.rows.map(x => x.status), ["match", "invalid"]);
  const big = await call("POST", "/api/players/jtta/import", { headers: asOwner, body: { dry_run: true, rows: new Array(5001).fill({ name: "a", furigana: "b", jtta_id: "1" }) } });
  assert.strictEqual(big.status, 400);
});

test("公開側(未ログイン)のどのGETにも、JTTA ID・JTTA登録の氏名・ふりがなが出ない", async () => {
  await put(p1.id, { jtta_id: MARK_ID, jtta_name: MARK_NAME, jtta_furigana: MARK_FURI, verified: true });
  db.kvSet("public_players_enabled", "1");
  const regexPaths = new Map([
    [String(/^\/(?:\.env(?:\..*)?|[^/]+\.env)$/i), ["/.env", "/.env.fixture", "/fixture.env"]],
    [String(/^\/uploads\/(seal|logo)\.(png|jpg|jpeg)$/), ["seal", "logo"].flatMap(n => ["png", "jpg", "jpeg"].map(e => "/uploads/" + n + "." + e))],
  ]);
  const routes = app._router.stack
    .filter(({ route }) => route && (route.methods.get || route.methods._all))
    .flatMap(({ route }) => route.path)
    .flatMap(pattern => {
      if (typeof pattern === "string") return [pattern];
      const paths = regexPaths.get(String(pattern));
      assert.ok(paths, "GETルートの合成URLが未登録: " + pattern);
      return paths;
    });
  assert.ok(routes.length > 100);
  const found = [];
  for (const route of routes) {
    const url = encodeURI(route.replace(/players\/:id/g, "players/" + p1.id).replace(/:pid/g, p1.id).replace(/:id/g, tour.id).replace(/:\w+/g, p1.id).replace(/\*/g, "x"))
      + "?q=" + encodeURIComponent(NAME) + "&event=" + encodeURIComponent("男子シングルス");
    const r = await call("GET", url);
    if ([MARK_ID, MARK_NAME, MARK_FURI].some(m => r.text.includes(m))) found.push(route);
  }
  assert.deepStrictEqual(found, []);
});

test("選手の管理用の取得(GET /api/players・詳細)にもJTTAの項目は混ざらない(専用APIだけが返す)", async () => {
  const list = await call("GET", "/api/players", { headers: asAdmin });
  assert.ok(!list.text.includes(MARK_ID) && !list.text.includes(MARK_NAME));
  const one = await call("GET", "/api/players/" + p1.id, { headers: asAdmin });
  assert.ok(!one.text.includes(MARK_ID) && !one.text.includes(MARK_NAME));
  const pub = await call("GET", "/api/pub/players");
  assert.ok(![MARK_ID, MARK_NAME, MARK_FURI].some(m => pub.text.includes(m)));
});

test("マージ: 残す側に登録が無ければ引き継ぎ、取り消しで戻る", async () => {
  const a = db.createPlayer({ name: "統合甲", furigana: "とうごう こう", team: "架空" });
  const b = db.createPlayer({ name: "統合乙", furigana: "とうごう おつ", team: "架空" });
  db.playerJtta.set(b.id, { jtta_id: "5555", verified: true }, "tester");
  const merged = db.mergePlayers(a.id, b.id, {});
  assert.ok(merged.ok, merged.error);
  assert.strictEqual(db.playerJtta.get(a.id).jtta_id, "5555");
  assert.strictEqual(db.playerJtta.get(b.id).jtta_id, "");
  assert.ok(db.unmergePlayers(merged.merge_id, {}).ok);
  assert.strictEqual(db.playerJtta.get(b.id).jtta_id, "5555");
  assert.strictEqual(db.playerJtta.get(a.id).jtta_id, "");
});

test("選手を削除するとJTTAの行も消える", async () => {
  const x = db.createPlayer({ name: "削除対象", furigana: "さくじょ たいしょう", team: "架空" });
  db.playerJtta.set(x.id, { jtta_id: "6666" }, "tester");
  assert.ok(db.deletePlayer(x.id).ok);
  assert.strictEqual(db.playerJtta.get(x.id).jtta_id, "");
});

test("編集履歴: JTTAの登録・変更が選手の履歴に出る", async () => {
  const r = await put(p2.id, { jtta_id: "9901" });
  assert.strictEqual(r.status, 200);
  const h = json(await call("GET", "/api/admin/record-history/player/" + p2.id, { headers: asAdmin }));
  assert.ok(h.rows.length > 0);
});

test("印刷・PDFの項目: JTTAは選んだときだけ載り、項目を省略した出力には載らない", async () => {
  await put(p1.id, { jtta_id: MARK_ID, jtta_name: MARK_NAME, verified: true });
  const base = "/api/players/" + p1.id + "/match-report?output=print";
  const none = await call("GET", base, { headers: asAdmin });
  assert.strictEqual(none.status, 200);
  assert.ok(!none.text.includes(MARK_ID), "項目を省略した出力にJTTA IDを載せない");
  const named = await call("GET", base + "&fields=name,team,summary,matches", { headers: asAdmin });
  assert.ok(!named.text.includes(MARK_ID));
  const withJtta = await call("GET", base + "&fields=name,jtta", { headers: asAdmin });
  assert.ok(withJtta.text.includes(MARK_ID) && withJtta.text.includes("確認済"));
  const bad = await call("GET", base + "&fields=name,secret", { headers: asAdmin });
  assert.strictEqual(bad.status, 400);
});
