// server.js を実プロセスで起動し、横断的関心事(PII sanitize / 認可 / op_id冪等)を fetch で最小スモーク。
// 既存テストは DAL(db) のみ検証し server.js の209ルートは0件だった(認証/PII漏洩のリグレッションが緑のまま
// デプロイ到達し得る)。supertest 等の依存は足さず、サブプロセス + 組込fetch で in-process相当を担保する。
// 実行: node --test test/server-smoke.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

const PORT = 3912;
const KEY = "smoke-admin-key-xyz";
const OWNER = "smoke-owner-key-2468";
const BASE = `http://127.0.0.1:${PORT}`;
const DB = "/tmp/ktta_smoke_" + process.pid + ".db";
let srv;

const jhead = { "Content-Type": "application/json" };
const akhead = { ...jhead, "X-Admin-Key": KEY };
const owhead = { ...akhead, "X-Owner-Key": OWNER };
const adminPut = (p, b) => fetch(BASE + p, { method: "PUT", headers: akhead, body: JSON.stringify(b) }).then(r => r.json());
const adminPost = async (p, b, headers = akhead) => {
  const out = await fetch(BASE + p, { method: "POST", headers, body: JSON.stringify(b) }).then(r => r.json());
  // 既存の公開閲覧系スモークは、明示公開した大会だけを対象にする。
  if (p === "/api/tournaments" && out && out.id) await adminPut(`/api/tournaments/${out.id}`, { public_view_enabled: true });
  return out;
};
async function playerSession(playerId) {
  const issued = await adminPost(`/api/players/${playerId}/access-code`, {});
  assert.ok(issued.code, "本人確認コードを発行");
  const login = await fetch(BASE + "/api/auth/player/session", { method: "POST", headers: jhead,
    body: JSON.stringify({ player_id: playerId, code: issued.code }) });
  assert.strictEqual(login.status, 200, "選手本人ログイン");
  return (login.headers.get("set-cookie") || "").split(";")[0];
}

before(async () => {
  srv = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, DB_PATH: DB, NODE_ENV: "test", SSE_MAX: "10", OWNER_KEY: OWNER, PUBLIC_BASE_URL: BASE, SMTP_USER: "", SMTP_PASS: "" },
    stdio: "ignore",
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + "/api/health"); if (r.ok) return; } catch (e) {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error("server が起動しませんでした");
});

after(() => {
  if (srv) try { srv.kill("SIGKILL"); } catch (e) {}
  for (const ext of ["", "-wal", "-shm"]) try { fs.rmSync(DB + ext, { force: true }); } catch (e) {}
});

test("役員登録は共用回線から複数人が申し込め、同じメールの連続試行は制限する", async () => {
  const register = async (email, password = "Fixture-pass1") => {
    const r = await fetch(BASE + "/api/auth/admin/register", {
      method: "POST",
      headers: { ...jhead, Origin: BASE },
      body: JSON.stringify({ email, name: "試験 担当", password, password2: password }),
    });
    return { status: r.status, body: await r.json() };
  };
  for (let i = 0; i < 5; i++) {
    assert.strictEqual((await register("operator0@example.invalid", "short")).status, 400);
  }
  for (let i = 0; i < 6; i++) {
    const result = await register(`operator${i}@example.invalid`);
    assert.strictEqual(result.status, 202, result.body.error);
  }
  for (let i = 0; i < 4; i++) {
    assert.strictEqual((await register("  OPERATOR0@example.invalid  ")).status, 409);
  }
  const limited = await register("operator0@example.invalid");
  assert.strictEqual(limited.status, 429);
  assert.match(limited.body.error, /メールアドレス/);
  assert.strictEqual((await register("another@example.invalid")).status, 202);
});

test("選手戦績のPDFと印刷は管理者専用で、選んだ項目・戦績だけを出す", async () => {
  const player = await adminPost("/api/players", { name: "試験 戦績", team: "試験所属", note: "内部メモ帳票外" });
  assert.ok(player.id);
  const records = `/api/players/${player.id}/match-records`;
  assert.ok((await adminPost(records, { won: true, event: "選考会ダブルス", opponent_name: "試験 相手", my_score: 3, opp_score: 1 })).id);
  assert.ok((await adminPost(records, { won: false, event: "対象外シングルス", opponent_name: "試験 別相手", my_score: 0, opp_score: 3 })).id);
  const report = BASE + `/api/players/${player.id}/match-report`;
  const search = new URLSearchParams({ output: "print", fields: "summary,matches", q: "選考会" });
  const denied = await fetch(report + "?" + search);
  assert.strictEqual(denied.status, 401);

  const print = await fetch(report + "?" + search, { headers: akhead });
  assert.strictEqual(print.status, 200);
  assert.match(print.headers.get("cache-control"), /no-store/);
  const html = await print.text();
  assert.match(html, /勝敗集計　1勝 0敗/);
  assert.match(html, /選考会ダブルス/);
  assert.match(html, /3－1/);
  assert.doesNotMatch(html, /試験 戦績|試験所属|内部メモ帳票外|対象外シングルス/);

  const invalid = await fetch(report + "?output=pdf&fields=note", { headers: akhead });
  assert.strictEqual(invalid.status, 400);
  const pdf = await fetch(report + "?output=pdf&fields=name,team,summary,matches", { headers: akhead });
  assert.strictEqual(pdf.status, 200);
  assert.match(pdf.headers.get("content-type"), /application\/pdf/);
  assert.match(pdf.headers.get("content-disposition"), /^attachment/);
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.ok(bytes.subarray(0, 5).equals(Buffer.from("%PDF-")));
});

test("(a) 公開レスポンスに秘密フィールド(referee_token/passcode)が露出しない (sanitize契約)", async () => {
  const t = await adminPost("/api/tournaments", { name: "smoke", date: "2027-01-01" });
  assert.ok(t.id, "大会作成");
  // 秘密値を設定(referee_token は tournament PUT 経由を試す)
  await adminPut(`/api/tournaments/${t.id}`, { referee_token: "SECRET_TOKEN_ZZZ", referee_passcode: "778899", referee_passcode_required: 1 });
  // 公開 GET (認証なし)
  const pub = await fetch(BASE + `/api/public/tournaments/${t.id}`).then(r => r.json());
  const s = JSON.stringify(pub);
  assert.ok(!s.includes("SECRET_TOKEN_ZZZ"), "referee_token の値が公開に漏れない");
  assert.ok(!s.includes("778899"), "referee_passcode の値が公開に漏れない");
  ["referee_token", "referee_passcode", "referee_passcode_required"].forEach(k =>
    assert.ok(!(k in pub), `秘密キー ${k} 自体が公開レスポンスに存在しない`));
});

test("(a2) 公開 /matches の射影契約: next_match_id/next_slot は公開・内部列は落ちる", async () => {
  // #10 観戦のSVG罫線化: 観戦側が実配線どおりの山を描くため next_match_id/next_slot を公開する。
  // 一方で内部列(承認待ち・Elo差分・速報生JSON・呼出回数)は引き続き落ちることを同時に固定する。
  const t = await adminPost("/api/tournaments", { name: "smokeProj", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1,
    event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  for (let i = 1; i <= 4; i++) await adminPost(`/api/tournaments/${t.id}/entrants`,
    { event: "男子シングルス", name: "射影" + i, team: "T" + i });
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "男子シングルス" });
  const ms = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  assert.ok(Array.isArray(ms) && ms.length >= 3, "公開matchesが返る");
  const r1 = ms.find(m => (m.bracket_round || 1) === 1);
  assert.ok(r1.next_match_id, "next_match_id が公開に含まれる(SVG罫線ボードの前提)");
  assert.ok(r1.next_slot === 1 || r1.next_slot === 2, "next_slot が公開に含まれる");
  ["pending_result", "winner_rating_delta", "live_sets_json", "live_score_rev",
   "call_count", "sets_json", "referee_id"].forEach(k =>
    assert.ok(!(k in r1), `内部列 ${k} は公開に含まれない`));
});

test("(b) admin限定ルートは X-Admin-Key 無しで拒否(401/503)", async () => {
  const t = await adminPost("/api/tournaments", { name: "smoke2", date: "2027-01-01" });
  const cases = [
    ["GET", `/api/tournaments/${t.id}/roster.json`, null],          // 名簿(PII)
    ["GET", `/api/tournaments/${t.id}/receipts.json`, null],        // 領収書(PII/金額)
    ["POST", `/api/tournaments/${t.id}/bracket`, { event: "x" }],   // ブラケット生成
    ["POST", `/api/tournaments`, { name: "x", date: "2027-01-01" }],// 大会作成
  ];
  for (const [m, p, b] of cases) {
    const r = await fetch(BASE + p, { method: m, headers: b ? jhead : {}, body: b ? JSON.stringify(b) : undefined });
    assert.ok(r.status === 401 || r.status === 503, `${m} ${p} は無認証で拒否(実際 ${r.status})`);
  }
  // 正しいキーなら通る(対照)
  const ok = await fetch(BASE + `/api/tournaments/${t.id}/roster.json`, { headers: akhead });
  assert.ok(ok.ok, "正しいキーなら roster.json は200: " + ok.status);
});

test("(c) op_id 冪等: 同一 op_id の finish 二重送信で二重適用されない", async () => {
  const t = await adminPost("/api/tournaments", { name: "smoke3", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  for (const nm of ["山田 太郎", "鈴木 一"]) await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "男子シングルス", name: nm, status: "confirmed" });
  const gen = await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "男子シングルス", regenerate: true });
  assert.ok(gen.success, "ブラケット生成: " + JSON.stringify(gen).slice(0, 80));
  // 唯一の試合(決勝)を取得
  const matches = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const list = Array.isArray(matches) ? matches : (matches.matches || []);
  const m = list.find(x => x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE");
  assert.ok(m, "実戦の試合がある");
  const body = { winner_slot: 1, sets: [[11, 5], [11, 7], [11, 9]], op_id: "smoke-op-123" };
  const r1 = await adminPost(`/api/matches/${m.id}/finish`, body);
  const r2 = await adminPost(`/api/matches/${m.id}/finish`, body); // 同一 op_id 再送
  assert.ok(!r1.error, "1回目 finish 成功: " + JSON.stringify(r1).slice(0, 80));
  assert.deepStrictEqual({ w: r2.winner_name, s: r2.winner_sets }, { w: r1.winner_name, s: r1.winner_sets },
    "同一op_id再送は同一結果(冪等)で二重適用されない");
  // 試合は1回だけ完了している
  const after = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const alist = Array.isArray(after) ? after : (after.matches || []);
  const done = alist.find(x => x.id === m.id);
  assert.strictEqual(done.status, "completed", "試合は completed");
});

test("(c2) op_id 冪等: 同一 op_id の recall 二重送信で call_count が +1 のまま(オフライン再送対策)", async () => {
  const t = await adminPost("/api/tournaments", { name: "smoke-recall", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  for (const nm of ["呼出 一郎", "呼出 二郎"]) await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "男子シングルス", name: nm, status: "confirmed" });
  const gen = await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "男子シングルス", regenerate: true });
  assert.ok(gen.success, "ブラケット生成");
  await adminPut(`/api/tournaments/${t.id}`, { status: "ongoing" });   // 呼出は ongoing のみ可(#9)
  const matches = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const list = Array.isArray(matches) ? matches : (matches.matches || []);
  const m = list.find(x => x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE");
  const called = await adminPost(`/api/matches/${m.id}/call`, { table_no: 1 });
  assert.ok(!called.error, "呼出成功: " + JSON.stringify(called).slice(0, 80));
  // 呼出(call)自体が call_count=1 を立てるため、再コール1回目後は 2 が正
  const body = { op_id: "smoke-recall-op-1" };
  const r1res = await fetch(BASE + `/api/matches/${m.id}/recall`, { method: "POST", headers: akhead, body: JSON.stringify(body) });
  const r1 = await r1res.json();
  const r2res = await fetch(BASE + `/api/matches/${m.id}/recall`, { method: "POST", headers: akhead, body: JSON.stringify(body) });
  const r2 = await r2res.json();
  assert.strictEqual(parseInt(r1.call_count) || 0, 2, "再コール1回目で call_count=2(呼出1+再コール1): " + JSON.stringify(r1).slice(0, 80));
  assert.strictEqual(r2res.headers.get("X-Idempotent-Replay"), "1", "2回目はリプレイ応答");
  assert.strictEqual(parseInt(r2.call_count) || 0, 2, "同一op_id再送でも call_count=2 のまま(+2しない)");
  // 別 op_id なら +1 される(対照=通常の再コールは機能する)
  const r3 = await adminPost(`/api/matches/${m.id}/recall`, { op_id: "smoke-recall-op-2" });
  assert.strictEqual(parseInt(r3.call_count) || 0, 3, "別op_idの再コールは +1 されて3");
});

test("(d) 抽選ドロー: HTTP で draw→再現性→両山Excel出力→認可", async () => {
  const EV = "一般男子シングルス";
  const t = await adminPost("/api/tournaments", { name: "抽選smoke", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: EV, type: "singles", fee: 0 }] });
  const ids = [];
  for (let i = 1; i <= 8; i++) {
    const e = await adminPost(`/api/tournaments/${t.id}/entrants`, { event: EV, name: "選手" + i, team: "ク" + (i % 3), status: "confirmed" });
    if (e && (e.id || (e.entrant && e.entrant.id))) ids.push(e.id || e.entrant.id);
  }
  // 上位2人にシード(取れた id があれば)
  for (let k = 0; k < Math.min(2, ids.length); k++) await adminPut(`/api/entrants/${ids[k]}`, { seed: k + 1 });

  // 事前検査(プリフライト)
  const rdy = await fetch(BASE + `/api/tournaments/${t.id}/bracket/draw-readiness?event=${encodeURIComponent(EV)}`, { headers: akhead }).then(r => r.json());
  assert.ok(rdy.ok, "事前検査ok: " + JSON.stringify(rdy.issues));
  // プレビュー(DBを書かない)
  const pv = await adminPost(`/api/tournaments/${t.id}/bracket/draw`, { event: EV, draw_seed: 777, separate_by: "team", preview: true });
  assert.ok(pv.preview && pv.pairs && pv.pairs.length === 4, "プレビューでR1ペア返る");
  // 確定に実施者名が無いと拒否
  const noBy = await fetch(BASE + `/api/tournaments/${t.id}/bracket/draw`, { method: "POST", headers: akhead, body: JSON.stringify({ event: EV, draw_seed: 777 }) });
  assert.strictEqual(noBy.status, 400, "drawn_by 無しの確定は拒否");
  // 抽選(種固定で再現性を確認・実施者名付き)
  const d1 = await adminPost(`/api/tournaments/${t.id}/bracket/draw`, { event: EV, draw_seed: 777, separate_by: "team", drawn_by: "ops-01" });
  assert.ok(d1.success, "抽選成功: " + JSON.stringify(d1).slice(0, 120));
  assert.strictEqual(d1.draw_seed, 777, "draw_seed 返却");
  assert.strictEqual(d1.bracket_size, 8, "枠数8");
  assert.ok(d1.draw_log_id, "draw_log に記録");
  const r1 = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const slots1 = (Array.isArray(r1) ? r1 : r1.matches || []).filter(m => m.bracket_round === 1)
    .sort((a, b) => a.bracket_pos - b.bracket_pos).map(m => [m.player1_name, m.player2_name]);
  // 同じ種で引き直すと同一配置(force 不要: 結果未入力)
  const d2 = await adminPost(`/api/tournaments/${t.id}/bracket/draw`, { event: EV, draw_seed: 777, separate_by: "team", drawn_by: "ops-01" });
  assert.ok(d2.success, "再抽選成功");
  const r2 = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const slots2 = (Array.isArray(r2) ? r2 : r2.matches || []).filter(m => m.bracket_round === 1)
    .sort((a, b) => a.bracket_pos - b.bracket_pos).map(m => [m.player1_name, m.player2_name]);
  assert.deepStrictEqual(slots2, slots1, "同一 draw_seed は同一配置(再現性)");

  // 両山Excel出力(運営)
  const xa = await fetch(BASE + `/api/tournaments/${t.id}/bracket/export.xlsx?event=${encodeURIComponent(EV)}`, { headers: akhead });
  assert.strictEqual(xa.status, 200, "Excel 200");
  assert.match(xa.headers.get("content-type") || "", /spreadsheetml/, "xlsx content-type");
  const buf = Buffer.from(await xa.arrayBuffer());
  assert.ok(buf.length > 1000 && buf[0] === 0x50 && buf[1] === 0x4b, "xlsx本体(PKzip)が返る: " + buf.length);

  // 公開読取版も 200
  const xp = await fetch(BASE + `/api/public/tournaments/${t.id}/bracket/export.xlsx?event=${encodeURIComponent(EV)}`);
  assert.strictEqual(xp.status, 200, "公開Excel 200");

  // 認可: 管理版を鍵なしで叩くと拒否
  const noauth = await fetch(BASE + `/api/tournaments/${t.id}/bracket/export.xlsx?event=${encodeURIComponent(EV)}`);
  assert.ok(noauth.status === 401 || noauth.status === 403, "鍵なし管理Excelは拒否(" + noauth.status + ")");
});

test("(e) 静的キャッシュ: ?v=有=immutable / 無=no-cache、HTMLは版注入+no-cache(即時反映の起点)", async () => {
  const v = await fetch(BASE + "/shared/common.js?v=abc");
  assert.match(v.headers.get("cache-control") || "", /max-age=31536000.*immutable/, "?v=有は immutable");
  const nv = await fetch(BASE + "/shared/common.js");
  assert.match(nv.headers.get("cache-control") || "", /no-cache/, "?v=無は no-cache");
  const html = await fetch(BASE + "/viewer");
  assert.match(html.headers.get("cache-control") || "", /no-cache/, "HTML自体は no-cache");
  const body = await html.text();
  assert.match(body, /\/shared\/common\.js\?v=/, "common.js に版注入");
  assert.match(body, /\/shared\/[^"']+\.(?:svg|png)\?v=/, "アイコンにも版注入");
});

test("(f) 公開 /matches: 内部列を射影で除去・表示列は維持・ETagで304", async () => {
  const t = await adminPost("/api/tournaments", { name: "proj", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "S", type: "singles", fee: 0 }] });
  for (const nm of ["山田 太郎", "鈴木 一"]) await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "S", name: nm, status: "confirmed" });
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "S", regenerate: true });
  const list0 = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const m = list0.find(x => x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE");
  await adminPost(`/api/matches/${m.id}/finish`, { winner_slot: 1, sets: [[11, 5], [11, 7], [11, 9]], referee_name: "審判花子" });
  const list = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const row = list.find(x => x.id === m.id);
  // 内部列は消えている(next_match_id/next_slot は #10 で公開に変更=下の維持リストへ移動)
  ["referee_id", "pending_result", "winner_rating_delta", "loser_rating_delta", "sets_json", "tournament_id", "created_at", "call_count"]
    .forEach(k => assert.ok(!(k in row), `内部列 ${k} が公開 /matches から除去`));
  // 表示に要る列は残っている(referee_name は viewer が「審判: X」で表示=公開意図)
  // referee_name は viewer が「審判: X」で表示する公開意図の列なので射影で残す(値は審判割当で入る)。
  // next_match_id/next_slot は観戦のSVG罫線ボードが実配線どおりの山を描くための公開列(#10)。
  ["referee_name", "sets", "winner_name", "player1_name", "status", "bracket_round", "next_match_id", "next_slot"]
    .forEach(k => assert.ok(k in row, `表示列 ${k} は維持`));
  // ETag/304: 未変化の再取得は本体0
  const r1 = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`);
  const etag = r1.headers.get("etag");
  assert.ok(etag, "ETag が付く");
  const r2 = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`, { headers: { "If-None-Match": etag } });
  assert.strictEqual(r2.status, 304, "未変化は304");
});

test("(g) /live 射影: 再コール系(call_count*/recall/called_at)を保持し内部列のみ除去(P4回帰)", async () => {
  const t = await adminPost("/api/tournaments", { name: "live-proj", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "S", type: "singles", fee: 0 }] });
  for (const nm of ["山田 太郎", "鈴木 一"]) await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "S", name: nm, status: "confirmed" });
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "S", regenerate: true });
  const list = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const m = list.find(x => x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE");
  await adminPost(`/api/matches/${m.id}/finish`, { winner_slot: 1, sets: [[11, 5], [11, 7], [11, 9]] });
  const live = await fetch(BASE + `/api/public/tournaments/${t.id}/live`).then(r => r.json());
  const rf = (live.recent_finished || []).find(x => x.id === m.id);
  assert.ok(rf, "直近結果に終了試合がある");
  // 再コール系は /viewer/live がバッジ/呼出時刻に使う=保持(キーが存在すること。値0でも可)。
  // 実在カラムは call_count/call_count_p1/call_count_p2/called_at(recall_count列は存在しない)。
  ["call_count", "call_count_p1", "call_count_p2", "called_at"].forEach(k =>
    assert.ok(k in rf, `再コール列 ${k} は /live で保持`));
  // 表示列は維持
  ["winner_name", "player1_name", "sets", "status"].forEach(k => assert.ok(k in rf, `表示列 ${k} 維持`));
  // 内部列は除去
  ["referee_id", "winner_rating_delta", "loser_rating_delta", "next_match_id", "sets_json", "tournament_id"].forEach(k =>
    assert.ok(!(k in rf), `内部列 ${k} は /live から除去`));
});

test("(g2) /live callable: 待機理由(blocks/is_blocked)を射影し内部ID(locked_by_match)は除去", async () => {
  const t = await adminPost("/api/tournaments", { name: "live-blocks", date: "2027-01-02" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "S", type: "singles", fee: 0 }] });
  for (const nm of ["甲 一", "乙 二", "丙 三", "丁 四"]) await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "S", name: nm, status: "confirmed" });
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "S", regenerate: true });
  const live = await fetch(BASE + `/api/public/tournaments/${t.id}/live`).then(r => r.json());
  assert.ok((live.callable || []).length >= 1, "呼べる試合が射影される");
  const cb = live.callable[0];
  assert.ok("is_blocked" in cb && Array.isArray(cb.blocks), "callable に blocks/is_blocked を射影(待機理由表示用)");
  // 公開 live の block には内部の試合ID(locked_by_match)を含めない(観戦に不要・内部メタ最小化)。
  (live.callable || []).forEach(c => (c.blocks || []).forEach(b =>
    assert.ok(!("locked_by_match" in b), "公開liveのblockから locked_by_match を除去")));
});

test("(h) /api/lan-info: 端末接続用のURLとローカル生成QR(外部QR非依存)を返す", async () => {
  const info = await fetch(BASE + "/api/lan-info", { headers: akhead }).then(r => r.json());
  assert.ok(typeof info.port === "number", "port を返す");
  assert.ok(Array.isArray(info.ips), "ips 配列");
  assert.ok(Array.isArray(info.urls), "urls 配列");
  if (info.ips.length) {
    const admin = info.urls.find(u => u.path === "admin");
    assert.ok(admin && /^http:\/\/[\d.]+:\d+\/admin$/.test(admin.url), "admin の LAN URL: " + (admin && admin.url));
    assert.ok(admin.qr && admin.qr.startsWith("<svg"), "ローカル生成のQR(SVG)が付く=外部QRサービス不要");
  }
});

test("(k) /api/qr.svg: 公開ローカルQR(外部QR非依存)。SVGを返し長さ上限/空textを拒否", async () => {
  // 観戦ビュー共有などの非機密QRをローカル生成(api.qrserver.com 撤去の回帰)。
  const ok = await fetch(BASE + "/api/qr.svg?text=" + encodeURIComponent("http://example.com/live"));
  assert.strictEqual(ok.status, 200, "200で返る");
  assert.match(ok.headers.get("content-type") || "", /image\/svg\+xml/, "image/svg+xml");
  const body = await ok.text();
  assert.match(body, /<svg/, "SVGを返す");
  assert.ok(!body.includes("<script"), "SVGにscript無(安全)");
  // 空text/超長textは拒否
  assert.strictEqual((await fetch(BASE + "/api/qr.svg?text=")).status, 400, "空textは400");
  const long = "x".repeat(600);
  assert.strictEqual((await fetch(BASE + "/api/qr.svg?text=" + long)).status, 400, "512超は400");
});

test("(l) /api/admin/qr: 機密URL用QRは管理キー必須・SVGをJSONで返す", async () => {
  // 審判トークンを含むQRは公開エンドポイントのアクセスログに残さないため管理側で生成。
  const noKey = await fetch(BASE + "/api/admin/qr?text=" + encodeURIComponent("http://x/ref?t=SECRET"));
  assert.ok(noKey.status === 401 || noKey.status === 403, "キー無は拒否: " + noKey.status);
  const ok = await fetch(BASE + "/api/admin/qr?text=" + encodeURIComponent("http://x/ref?t=SECRET"), { headers: akhead }).then(r => r.json());
  assert.match(ok.svg || "", /<svg/, "管理キーでSVGを返す");
});

test("(m) コート別 審判QR: 審判入力ON時に各コートのローカルQR+到達可能なURL(localhost→LAN置換)を返す", async () => {
  const t = await adminPost("/api/tournaments", { name: "QR大会", date: "2027-01-01", court_count: 44 });
  // 審判入力OFFのうちは400(先に有効化が必要)
  const off = await fetch(BASE + `/api/admin/tournaments/${t.id}/referee-court-qr`, { headers: akhead });
  assert.strictEqual(off.status, 400, "審判入力OFFは400");
  // 有効化(トークン自動発行)
  await adminPut(`/api/admin/tournaments/${t.id}/referee-input`, { enabled: true });
  const full = await fetch(BASE + `/api/admin/tournaments/${t.id}/referee-court-qr`, { headers: akhead }).then(r => r.json());
  assert.equal(full.count, 44);
  assert.deepEqual(full.courts.map(c => c.court), Array.from({length: 44}, (_, i) => i + 1));
  assert.ok(full.courts.every(c => c.qr.includes("<svg")));
  const r = await fetch(BASE + `/api/admin/tournaments/${t.id}/referee-court-qr?courts=3`, { headers: akhead }).then(r => r.json());
  assert.strictEqual(r.count, 3, "指定枚数=3");
  assert.strictEqual((r.courts || []).length, 3, "3コート分");
  assert.match(r.courts[0].qr || "", /<svg/, "コートQRはローカルSVG");
  assert.ok(r.courts[0].url.includes("/ref#tid=") && r.courts[0].url.includes("&court=1") && r.courts[0].url.includes("&ct="),
    "URLは /ref#tid&court&ct 形式: " + r.courts[0].url);
  // localhost(127.0.0.1)アクセスは他端末から到達不能なため base を localhost のままにしない
  assert.ok(!/127\.0\.0\.1|localhost/.test(r.base), "baseはlocalhostでない(LAN IP置換): " + r.base);
  // コート別キーは別コートのキーでは通らない(自分のコート限定の契約)。?base= 明示も尊重
  const r2 = await fetch(BASE + `/api/admin/tournaments/${t.id}/referee-court-qr?courts=2&base=http://192.168.50.9:3000`, { headers: akhead }).then(r => r.json());
  assert.ok(r2.courts[0].url.startsWith("http://192.168.50.9:3000/ref#tid="), "?base=明示が反映");
});

test("(o) push subscribe は endpoint を検証(http/生IP/内部は拒否・既知プッシュhostのみ許可 / #8 SSRF)", async () => {
  const p = await adminPost("/api/players", { name: "通知検証", team: "合成" });
  const cookie = await playerSession(p.id);
  const sub = (ep) => fetch(BASE + "/api/push/subscribe", { method: "POST", headers: { ...jhead, Cookie: cookie, Origin: BASE },
    body: JSON.stringify({ subscription: { endpoint: ep, keys: { p256dh: "x", auth: "y" } } }) }).then(r => r.json().then(j => ({ status: r.status, j })));
  const http = await sub("http://fcm.googleapis.com/x");
  assert.ok(/不正/.test(http.j.error || ""), "httpは拒否: " + JSON.stringify(http.j));
  const ip = await sub("https://10.0.0.5/x");
  assert.ok(/不正/.test(ip.j.error || ""), "生IPは拒否");
  const localhost = await sub("https://localhost/x");
  assert.ok(/不正/.test(localhost.j.error || ""), "localhostは拒否");
  const evil = await sub("https://evil.example.com/x");
  assert.ok(/不正/.test(evil.j.error || ""), "未知hostは拒否");
  // 既知プッシュhostは endpoint 検証を通過する(=エンドポイント不正エラーにはならない)
  const fcm = await sub("https://fcm.googleapis.com/fcm/send/abc123");
  assert.ok(!/エンドポイントが不正/.test(fcm.j.error || ""), "FCM host は通過: " + JSON.stringify(fcm.j));
});

// (p) 同期の鍵総当たりロックアウト試験は test/sync-lock.test.js に隔離(127.0.0.1 の失敗カウンタを
// ロックし、同一サーバを共有する (i)/(j) を 429 で汚染するため。独立プロセスで実行する)。

// ── オーナー(上級管理者)権限: 危険操作を ADMIN_KEY の上の OWNER_KEY へ隔離 ──
const OKEY = "smoke-owner-key-2468";
// 実施者名(日本語)はヘッダ(latin1)に直接入れられない。POST はボディ operator で運ぶ。
const ohead = { ...jhead, "X-Owner-Key": OKEY };

test("(q) オーナー権限: 危険操作は管理キーでは拒否され、オーナーキーで通る (隔離の契約)", async () => {
  // export/all は requireOwner へ昇格 → 管理キーだけでは 401
  const withAdmin = await fetch(BASE + "/api/export/all", { headers: akhead });
  assert.strictEqual(withAdmin.status, 401, "管理キーのみの export/all は拒否(オーナーへ昇格): " + withAdmin.status);
  // 誤ったオーナーキーは 401
  const wrong = await fetch(BASE + "/api/export/all", { headers: { "X-Owner-Key": "WRONG" } });
  assert.strictEqual(wrong.status, 401, "誤オーナーキーは401");
  // 正しいオーナーキーで通る
  const ok = await fetch(BASE + "/api/export/all", { headers: { "X-Owner-Key": OKEY } });
  assert.strictEqual(ok.status, 200, "正オーナーキーで export/all 200");
  // verify エンドポイント
  const v = await fetch(BASE + "/api/owner/verify", { headers: { "X-Owner-Key": OKEY } }).then(r => r.json());
  assert.ok(v.ok, "owner/verify ok");
});

test("(r) オーナー DB保存: .db を一貫スナップショットで返す(SQLiteヘッダ)", async () => {
  const res = await fetch(BASE + "/api/owner/db-download", { headers: { "X-Owner-Key": OKEY, "X-Owner-Operator": encodeURIComponent("保存太郎") } });
  assert.strictEqual(res.status, 200, "200で返る");
  const buf = Buffer.from(await res.arrayBuffer());
  assert.strictEqual(buf.slice(0, 15).toString("latin1"), "SQLite format 3", "SQLiteファイルを返す");
  assert.ok(buf.length > 1000, "中身がある");
});

test("(s) オーナー 全選手削除: 担当コードと件数の打鍵確認が必須・実行で自動バックアップ＋監査記録", async () => {
  // 選手を2人作る
  await adminPost("/api/players", { name: "削除対象A", team: "X" });
  await adminPost("/api/players", { name: "削除対象B", team: "X" });
  // GET /api/players は 2026-07-17 に requireAdmin 化(note等の生データ保護)。鍵つきで読む。
  const before = await fetch(BASE + "/api/players", { headers: akhead }).then(r => r.json());
  const total = before.length;
  assert.ok(total >= 2, "選手が居る: " + total);
  // 担当コードなし → 400
  const noOp = await fetch(BASE + "/api/owner/players/delete-all", { method: "POST",
    headers: { ...jhead, "X-Owner-Key": OKEY }, body: JSON.stringify({ confirm: total }) }).then(r => ({ s: r.status }));
  assert.strictEqual(noOp.s, 400, "担当コードなしは400");
  // 件数間違い → 400 (担当コードはボディで渡し、件数チェックを単独で検証)
  const badCount = await fetch(BASE + "/api/owner/players/delete-all", { method: "POST",
    headers: ohead, body: JSON.stringify({ confirm: total + 99, operator: "ops-01" }) }).then(r => ({ s: r.status }));
  assert.strictEqual(badCount.s, 400, "件数不一致は400");
  // 正しく削除 → ok + backup名 + 監査
  const ok = await fetch(BASE + "/api/owner/players/delete-all", { method: "POST",
    headers: ohead, body: JSON.stringify({ confirm: total, operator: "ops-01" }) }).then(r => r.json());
  assert.ok(ok.ok && ok.deleted === total && ok.backup, "削除成功+自動バックアップ: " + JSON.stringify(ok));
  const after = await fetch(BASE + "/api/players", { headers: akhead }).then(r => r.json());
  assert.strictEqual(after.length, 0, "全選手が消えた");
  // 監査ログに players_delete_all + 担当コード
  const audit = await fetch(BASE + "/api/owner/audit", { headers: { "X-Owner-Key": OKEY } }).then(r => r.json());
  const ev = (audit.log || []).find(e => e.action === "players_delete_all");
  assert.ok(ev && ev.operator === "ops-01", "監査に削除と担当コードが記録: " + JSON.stringify(ev));
});

test("(t) 機密.dbの送出は共有キャッシュ禁止(no-store)で硬化されている", async () => {
  // 全PIIを含む .db が中間キャッシュに残らないこと(snapshots/download と owner/db-download 両経路)。
  const mk = await fetch(BASE + "/api/admin/snapshots", { method: "POST", headers: { ...jhead, "X-Owner-Key": OKEY }, body: "{}" }).then(r => r.json());
  assert.ok(mk && mk.name, "スナップショット作成: " + JSON.stringify(mk));
  const dl = await fetch(BASE + "/api/admin/snapshots/download", { method: "POST",
    headers: { ...jhead, "X-Owner-Key": OKEY }, body: JSON.stringify({ name: mk.name }) });
  assert.strictEqual(dl.status, 200, "DL 200");
  assert.match(dl.headers.get("cache-control") || "", /no-store/, "snapshots/download は no-store");
  const dl2 = await fetch(BASE + "/api/owner/db-download", { headers: { "X-Owner-Key": OKEY } });
  assert.match(dl2.headers.get("cache-control") || "", /no-store/, "owner/db-download は no-store");
});

test("(u) 対戦の呼出は大会が ongoing のときだけ許可される(#9)", async () => {
  const t = await adminPost("/api/tournaments", { name: "呼出ガード", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  for (const nm of ["呼出 太郎", "呼出 次郎"]) await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "男子シングルス", name: nm, status: "confirmed" });
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "男子シングルス", regenerate: true });
  const list = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const arr = Array.isArray(list) ? list : (list.matches || []);
  const m = arr.find(x => x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE" && x.status === "pending");
  assert.ok(m, "pendingの実戦がある");
  // 既定は scheduled(進行中でない) → 呼出は拒否
  const denied = await adminPost(`/api/matches/${m.id}/call`, { table_no: 1 });
  assert.ok(denied.error && /進行中/.test(denied.error), "進行中でないと呼出拒否: " + JSON.stringify(denied).slice(0, 100));
  // 進行中にすると呼べる
  await adminPut(`/api/tournaments/${t.id}`, { status: "ongoing" });
  const ok = await adminPost(`/api/matches/${m.id}/call`, { table_no: 1 });
  assert.ok(!ok.error, "ongoing なら呼出成功: " + JSON.stringify(ok).slice(0, 100));
  const after = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const aarr = Array.isArray(after) ? after : (after.matches || []);
  assert.strictEqual(aarr.find(x => x.id === m.id).status, "on_table", "呼出後は on_table");
});

test("(v) プッシュ/マイ選手 管理: 一覧(名前付き)・個別/一括送信・強制削除 (#7/#10)", async () => {
  // 選手を作成 → その選手番号でプッシュ購読(マイ選手登録)
  const p = await adminPost("/api/players", { name: "通知 花子", team: "Z中" });
  const pid = p.id || (p.player && p.player.id);
  assert.ok(pid, "選手作成: " + JSON.stringify(p).slice(0, 80));
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/smoke-" + pid, keys: { p256dh: "BTestKeyNotReal0000000000000000000000000000000000000000000000000000000000000000000000000", auth: "authtest0000000000000000" } };
  const cookie = await playerSession(pid);
  const subRes = await fetch(BASE + "/api/push/subscribe", { method: "POST", headers: { ...jhead, Cookie: cookie, Origin: BASE }, body: JSON.stringify({ subscription: sub }) }).then(r => r.json());
  assert.ok(subRes.ok, "購読登録: " + JSON.stringify(subRes));
  // 一覧に名前付きで出る
  const listed = await fetch(BASE + "/api/admin/push/players", { headers: akhead }).then(r => r.json());
  const row = (listed.players || []).find(x => x.id === pid);
  assert.ok(row && row.name === "通知 花子" && row.devices >= 1, "名前付き一覧: " + JSON.stringify(row));
  // 個別送信(本文必須) — 実配信は失敗してもエンドポイントはok+端末数を返す
  const noBody = await adminPost(`/api/admin/push/players/${pid}/send`, { title: "x" });
  assert.ok(noBody.error, "本文なしは拒否");
  const sent = await adminPost(`/api/admin/push/players/${pid}/send`, { title: "招集", body: "至急本部へ" });
  // devices は実配信成功数(fakeエンドポイントは配信失敗するため0でも正)。エンドポイントの成否のみ検証。
  assert.ok(sent.ok && typeof sent.devices === "number", "個別送信ok: " + JSON.stringify(sent));
  // 一括送信
  const bc = await adminPost("/api/admin/push/broadcast", { title: "全体連絡", body: "雨天のため順延" });
  assert.ok(bc.ok && bc.players >= 1, "一括送信ok: " + JSON.stringify(bc));
  // 強制削除
  const del = await fetch(BASE + `/api/admin/push/players/${pid}`, { method: "DELETE", headers: akhead }).then(r => r.json());
  assert.ok(del.ok && del.removed >= 1, "強制削除ok: " + JSON.stringify(del));
  const after = await fetch(BASE + "/api/admin/push/players", { headers: akhead }).then(r => r.json());
  assert.ok(!(after.players || []).find(x => x.id === pid), "削除後は一覧から消える");
});

test("(w) 審判の割当/解放で ops フィンガープリントが変化する(他端末へSSE反映 #1/#9レビュー)", async () => {
  const t = await adminPost("/api/tournaments", { name: "審判FP", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  for (const nm of ["甲 太郎", "乙 次郎"]) await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "男子シングルス", name: nm, status: "confirmed" });
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "男子シングルス", regenerate: true });
  const list = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const arr = Array.isArray(list) ? list : (list.matches || []);
  const m = arr.find(x => x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE");
  assert.ok(m, "実戦の試合がある");
  const v1 = (await fetch(BASE + `/api/public/tournaments/${t.id}/ops-version`).then(r => r.json())).v;
  // 審判を割当 → フィンガープリント変化
  await adminPost(`/api/matches/${m.id}/referee`, { referee_name: "テスト審判" });
  const v2 = (await fetch(BASE + `/api/public/tournaments/${t.id}/ops-version`).then(r => r.json())).v;
  assert.notStrictEqual(v2, v1, "審判割当でフィンガープリント変化(SSE差分検知される)");
  // 解放 → さらに変化
  await adminPost(`/api/matches/${m.id}/referee`, { referee_id: null });
  const v3 = (await fetch(BASE + `/api/public/tournaments/${t.id}/ops-version`).then(r => r.json())).v;
  assert.notStrictEqual(v3, v2, "審判解放でもフィンガープリント変化");
});

test("非公開大会の全対戦と更新版は運営側だけ取得できる", async () => {
  const t = await adminPost("/api/tournaments", { name: "非公開進行検証", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}`, { public_view_enabled: false });
  const event = "男子シングルス";
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { event_config: [{ name: event, type: "singles" }] });
  for (const name of ["試験 左", "試験 右"]) {
    await adminPost(`/api/tournaments/${t.id}/entrants`, { event, name, status: "confirmed" });
  }
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event, regenerate: true });
  const admin = BASE + `/api/tournaments/${t.id}/operations`;
  assert.strictEqual((await fetch(BASE + `/api/public/tournaments/${t.id}/match-list`)).status, 404);
  for (const view of ["matches", "version", "standings"]) {
    assert.strictEqual((await fetch(admin + "?view=" + view + "&event=" + encodeURIComponent(event))).status, 401);
  }
  const matches = await fetch(admin + "?view=matches", { headers: akhead });
  assert.strictEqual(matches.status, 200);
  assert.match(matches.headers.get("cache-control"), /no-store/);
  assert.strictEqual((await matches.json()).total, 1);
  const state = await fetch(admin, { headers: akhead }).then(r => r.json());
  const version = await fetch(admin + "?view=version", { headers: akhead }).then(r => r.json());
  assert.strictEqual(state.revision, version.v);
});

test("(x) 公開 entrant 一覧は連絡先PII(contact_*/note/submission_id)を除去する (stripEntrantPII契約)", async () => {
  const t = await adminPost("/api/tournaments", { name: "entrantPII", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  // 連絡先PII付きの出場者を作成(申込原本相当の構造化列)。
  const PII = { contact_name: "保護者ハナコ", contact_email: "guardian@example.com", contact_tel: "090-1234-5678", note: "内部メモ:アレルギー有" };
  const e = await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "男子シングルス", name: "選手 太郎", status: "confirmed", ...PII });
  assert.ok(e && e.id, "entrant 作成: " + JSON.stringify(e).slice(0, 80));

  // 公開(未認証)一覧 → PII の値もキーも出ない
  const pubList = await fetch(BASE + `/api/public/tournaments/${t.id}/entrants`).then(r => r.json());
  const ps = JSON.stringify(pubList);
  ["保護者ハナコ", "guardian@example.com", "090-1234-5678", "アレルギー"].forEach(v =>
    assert.ok(!ps.includes(v), `公開一覧に PII "${v}" が漏れない`));
  const row = (Array.isArray(pubList) ? pubList : []).find(x => x.name === "選手 太郎") || {};
  assert.ok(row.name === "選手 太郎", "出場者自体は公開一覧に出る(名前はブラケット公開情報)");
  ["contact_name", "contact_email", "contact_tel", "note", "submission_id"].forEach(k =>
    assert.ok(!(k in row), `公開 entrant に秘匿キー ${k} が存在しない`));

  // 認証(admin)側の生 entrant には連絡先が含まれる = 除去は公開側だけ(契約の片側)。
  const adminRaw = await fetch(BASE + `/api/entrants/${e.id}`, { headers: akhead }).then(r => r.json());
  assert.strictEqual(adminRaw.contact_email, "guardian@example.com", "管理(認証)側では連絡先が見える=公開側だけ除去");
});

test("(t) 名簿取込 /roster/commit が open フラグを転送する(エントリーリスト=オープン大会のSS必須が効く)", async () => {
  const t = await adminPost("/api/tournaments", { name: "roster-http", date: "2027-11-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [] });
  const entries = [
    { type: "singles", event: "男子シングルス", name: "甲 太郎", team: "遠征ク", region: "帯広", gender: "male", division: "一般" },
    { type: "singles", event: "男子シングルス", name: "乙 次郎", team: "月ク", region: "北見", gender: "male", division: "一般" },
    { type: "singles", event: "男子シングルス", name: "丙 三郎", team: "空ク", region: "根室", gender: "male", division: "一般" },
    { type: "singles", event: "男子シングルス", name: "丁 四郎", team: "海ク", region: "札幌", gender: "male", division: "一般" },
  ];
  // open:true を HTTP で送る → event_config に open が付き、SS必須の readiness block が出る
  const r = await adminPost(`/api/tournaments/${t.id}/roster/commit`, { mode: "direct", open: true, entries }, owhead);
  assert.ok(r.ok && r.created === 4, "取込成功: " + JSON.stringify(r));
  const rdy = await fetch(BASE + `/api/tournaments/${t.id}/bracket/draw-readiness?event=${encodeURIComponent("男子シングルス")}`, { headers: akhead }).then(x => x.json());
  assert.ok((rdy.issues || []).some(i => i.code === "open_needs_super_seed"), "open転送でSS必須blockが発火(critical回帰防止): " + JSON.stringify(rdy.issues));
  // open:false(未指定)なら SS必須は付かない
  const t2 = await adminPost("/api/tournaments", { name: "roster-http2", date: "2027-11-02" });
  await adminPut(`/api/tournaments/${t2.id}/entry-settings`, { entries_open: 1, event_config: [] });
  await adminPost(`/api/tournaments/${t2.id}/roster/commit`, { mode: "direct", entries }, owhead);
  const rdy2 = await fetch(BASE + `/api/tournaments/${t2.id}/bracket/draw-readiness?event=${encodeURIComponent("男子シングルス")}`, { headers: akhead }).then(x => x.json());
  assert.ok(!(rdy2.issues || []).some(i => i.code === "open_needs_super_seed"), "open未指定はSS必須なし");
});

test("(u) 名簿取込→POST /bracket が entrant_ids で生成でき、DELETE /bracket は表だけ削除(名簿は残す)", async () => {
  const t = await adminPost("/api/tournaments", { name: "gen-http", date: "2027-12-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [] });
  const entries = [];
  for (let i = 1; i <= 6; i++) entries.push({ type: "singles", event: "男子シングルス", name: "選手" + i, team: "ク" + i, gender: "male", division: "一般" });
  const imp = await adminPost(`/api/tournaments/${t.id}/roster/commit`, { mode: "direct", entries }, owhead);
  assert.ok(imp.ok && imp.created === 6, "取込6: " + JSON.stringify(imp));
  // entrant_ids を取得して POST /bracket(旧player_ids不要=バグ修正)
  const ents = await fetch(BASE + `/api/tournaments/${t.id}/entrants`, { headers: akhead }).then(r => r.json());
  const ids = ents.filter(e => e.event === "男子シングルス").map(e => e.id);
  assert.strictEqual(ids.length, 6, "出場者6名");
  const g = await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "男子シングルス", entrant_ids: ids, regenerate: true });
  assert.ok(!g.error && g.total_matches > 0, "entrant_idsで生成: " + JSON.stringify(g));
  // DELETE /bracket: 表だけ削除→matches 0・entrants 残存
  const del = await fetch(BASE + `/api/tournaments/${t.id}/bracket?event=${encodeURIComponent("男子シングルス")}`, { method: "DELETE", headers: owhead }).then(r => r.json());
  assert.ok(del.ok, "表削除: " + JSON.stringify(del));
  const after = await fetch(BASE + `/api/tournaments/${t.id}/bracket?event=${encodeURIComponent("男子シングルス")}`, { headers: akhead }).then(r => r.json());
  const matchCount = (after.matches || after.rounds || []).length;
  assert.ok(!matchCount || matchCount === 0, "表は削除された");
  const entsAfter = await fetch(BASE + `/api/tournaments/${t.id}/entrants`, { headers: akhead }).then(r => r.json());
  assert.strictEqual(entsAfter.filter(e => e.event === "男子シングルス").length, 6, "名簿は残る(6名)");
});

test("(y) 旧・木の直接編集APIは410(表を編集に統合済み)・存続ルートはongoingで403(案B P8)", async () => {
  const t = await adminPost("/api/tournaments", { name: "P8ゲート", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  for (const nm of ["ゲート 一郎", "ゲート 二郎", "ゲート 三郎", "ゲート 四郎"])
    await adminPost(`/api/tournaments/${t.id}/entrants`, { event: "男子シングルス", name: nm, status: "confirmed" });
  await adminPost(`/api/tournaments/${t.id}/bracket`, { event: "男子シングルス", regenerate: true });
  // 旧9ルートは状態に関わらず410(Gone)+matchesが変わらない
  const before = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const goneRoutes = ["swap", "relink", "place-entrant", "set-slot", "set-slot-from-player",
    "set-seed-round", "swap-match", "add-seed", "promote-seed"];
  for (const g of goneRoutes) {
    const r = await fetch(BASE + `/api/tournaments/${t.id}/bracket/` + g,
      { method: "POST", headers: akhead, body: JSON.stringify({ event: "男子シングルス" }) });
    assert.strictEqual(r.status, 410, g + " は410: " + r.status);
    const body = await r.json();
    assert.ok(body.gone && /表を編集/.test(body.error), g + " の案内文");
  }
  const after = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  assert.strictEqual(JSON.stringify(after), JSON.stringify(before), "410では木が一切変わらない");
  // 存続ルート(生成・削除)は進行中403のまま
  await adminPut(`/api/tournaments/${t.id}`, { status: "ongoing" });
  const gen = await fetch(BASE + `/api/tournaments/${t.id}/bracket/generate`,
    { method: "POST", headers: akhead, body: JSON.stringify({ event: "男子シングルス", regenerate: true, force: true }) });
  assert.strictEqual(gen.status, 403, "generateはongoingで403");
  const del = await fetch(BASE + `/api/tournaments/${t.id}/bracket?event=` + encodeURIComponent("男子シングルス"),
    { method: "DELETE", headers: owhead });
  assert.strictEqual(del.status, 403, "DELETEはongoingで403");
});

test("(z) 割当表API: 下書き→編集→確定→旧経路編集でdirty→再確定 の一巡(案B P3)", async () => {
  const EV = "男子シングルス";
  const t = await adminPost("/api/tournaments", { name: "シートAPI検証", date: "2027-01-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: EV, type: "singles", fee: 0 }] });
  for (const nm of ["席 一郎", "席 二郎", "席 三郎", "席 四郎"])
    await adminPost(`/api/tournaments/${t.id}/entrants`, { event: EV, name: nm, status: "confirmed" });
  // 下書き作成(名簿から)
  const d = await adminPost(`/api/tournaments/${t.id}/bracket/sheet/draft`, { event: EV });
  assert.ok(d.ok && d.draft.size === 4, "下書き: " + JSON.stringify(d).slice(0, 100));
  // 編集(入替)→古いhashは409
  const r1 = await adminPost(`/api/tournaments/${t.id}/bracket/sheet/ops`,
    { event: EV, base_hash: d.draft.sheet_hash, ops: [{ op: "swap", a: 0, b: 3 }] });
  assert.ok(r1.ok, JSON.stringify(r1).slice(0, 100));
  const stale = await fetch(BASE + `/api/tournaments/${t.id}/bracket/sheet/ops`, { method: "POST", headers: akhead,
    body: JSON.stringify({ event: EV, base_hash: d.draft.sheet_hash, ops: [{ op: "swap", a: 1, b: 2 }] }) });
  assert.strictEqual(stale.status, 409, "古いbase_hashは409");
  // 確定→第1版・matchesが生成される
  const c = await adminPost(`/api/tournaments/${t.id}/bracket/sheet/confirm`, { event: EV, by: "検証" });
  assert.ok(c.ok && c.rev_no === 1, "確定: " + JSON.stringify(c).slice(0, 120));
  const ms = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  assert.ok((Array.isArray(ms) ? ms : []).length >= 3, "木が導出された");
  // 旧経路(生成し直し)で木を書き換える→シートが dirty になる(swap等の編集APIは410化済み)
  const sw = await adminPost(`/api/tournaments/${t.id}/bracket`, { event: EV, regenerate: true, force: true });
  assert.ok(!sw.error, "旧経路の再生成成功: " + JSON.stringify(sw).slice(0, 80));
  const st = await fetch(BASE + `/api/tournaments/${t.id}/bracket/sheet?event=` + encodeURIComponent(EV),
    { headers: akhead }).then(r => r.json());
  assert.ok(st.dirty, "旧経路の編集で dirty(共存フック)");
  // 下書き→再確定で第2版・dirty解消
  await adminPost(`/api/tournaments/${t.id}/bracket/sheet/draft`, { event: EV });
  const c2 = await adminPost(`/api/tournaments/${t.id}/bracket/sheet/confirm`, { event: EV, by: "検証", force: true });
  assert.ok(c2.ok && c2.rev_no === 2, "再確定=第2版: " + JSON.stringify(c2).slice(0, 100));
  const st2 = await fetch(BASE + `/api/tournaments/${t.id}/bracket/sheet?event=` + encodeURIComponent(EV),
    { headers: akhead }).then(r => r.json());
  assert.ok(!st2.dirty && st2.confirmed && st2.confirmed.rev_no === 2, "dirty解消・第2版が確定版");
});

test("(aa) 罫線ドラッグ→シード昇格の配線: draft→ops(set_entry_round)→confirm で大罫線・押し出しは未配置(旧set-seed-roundは410)", async () => {
  const EV = "男子シングルス";
  const t = await adminPost("/api/tournaments", { name: "シード昇格配線検証", date: "2027-02-02" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1, event_config: [{ name: EV, type: "singles", fee: 0 }] });
  for (const nm of ["昇格 一郎", "昇格 二郎", "昇格 三郎", "昇格 四郎"])
    await adminPost(`/api/tournaments/${t.id}/entrants`, { event: EV, name: nm, status: "confirmed" });
  // 旧・木の直接編集APIは410のまま(_applySeedRound は sheet 経路に配線し直した)
  const gone = await fetch(BASE + `/api/tournaments/${t.id}/bracket/set-seed-round`, { method: "POST", headers: akhead,
    body: JSON.stringify({ entrant_id: "x", entry_round: 2 }) });
  assert.strictEqual(gone.status, 410, "旧 set-seed-round は410 Gone");
  // クライアント(_applySeedRound)が辿るHTTPフロー: draft → ops(set_entry_round=2) → confirm
  const d = await adminPost(`/api/tournaments/${t.id}/bracket/sheet/draft`, { event: EV });
  assert.ok(d.ok && d.draft.size === 4, "下書き: " + JSON.stringify(d).slice(0, 100));
  const pos0 = d.draft.seats.find(s => s.entrant_id)?.pos ?? 0;
  const ops = await adminPost(`/api/tournaments/${t.id}/bracket/sheet/ops`,
    { event: EV, base_hash: d.draft.sheet_hash, ops: [{ op: "set_entry_round", pos: pos0, entry_round: 2 }] });
  assert.ok(ops.ok, JSON.stringify(ops).slice(0, 150));
  assert.ok(Array.isArray(ops.displaced) && ops.displaced.length === 1, "区画の隣接1名を未配置へ押し出す: " + JSON.stringify(ops.displaced));
  const c = await adminPost(`/api/tournaments/${t.id}/bracket/sheet/confirm`, { event: EV, by: "検証", reason: "登場回戦(シード)の設定" });
  assert.ok(c.ok, "確定: " + JSON.stringify(c).slice(0, 120));
  // 大罫線: 1回戦にBYE相手の試合が生まれる / 未配置に押し出された選手が残る
  const ms = await fetch(BASE + `/api/public/tournaments/${t.id}/matches`).then(r => r.json());
  const r1 = (Array.isArray(ms) ? ms : []).filter(m => (m.bracket_round || 1) === 1);
  assert.ok(r1.some(m => m.player1_name === "BYE" || m.player2_name === "BYE"), "1回戦に大罫線(BYE)が生まれる");
  const st = await fetch(BASE + `/api/tournaments/${t.id}/bracket/sheet?event=` + encodeURIComponent(EV),
    { headers: akhead }).then(r => r.json());
  assert.ok((st.unplaced || []).length === 1, "押し出された選手が未配置トレイに残る(消えない)");
});

test("(ab) 選手本人セッション: 他人のID直打ちを拒否し、監査ログに確認コードを残さない", async () => {
  const p1 = await adminPost("/api/players", { name: "本人 一郎", team: "合成クラブ" });
  const p2 = await adminPost("/api/players", { name: "他人 二郎", team: "合成クラブ" });
  assert.ok(p1.id && p2.id, "合成選手を作成");
  const issued = await adminPost(`/api/players/${p1.id}/access-code`, {});
  assert.ok(issued.code && issued.code.length >= 12, "本人確認コードは発行時だけ返る");
  const login = await fetch(BASE + "/api/auth/player/session", {
    method: "POST", headers: jhead,
    body: JSON.stringify({ player_id: p1.id, code: issued.code }),
  });
  assert.strictEqual(login.status, 200, "正しい選手番号とコードでログイン");
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  assert.match(cookie, /^ktta_session=/, "HttpOnlyセッションCookieを発行");
  const mine = await fetch(BASE + `/api/player/me/live-status?player_id=${encodeURIComponent(p2.id)}`, { headers: { Cookie: cookie } });
  assert.strictEqual(mine.status, 200, "本人セッションは自分の状態を取得");
  const mineBody = await mine.json();
  assert.strictEqual(mineBody.player.id, p1.id, "クエリの他人IDを無視し本人だけ返す");
  const anon = await fetch(BASE + "/api/player/me/live-status");
  assert.strictEqual(anon.status, 401, "Cookie無しの本人APIは拒否");
  const old = await fetch(BASE + `/api/public/players/${p2.id}/live-status`);
  assert.strictEqual(old.status, 410, "旧ID直打ちURLは廃止");
  const audit = await fetch(BASE + "/api/owner/access-audit?limit=50", { headers: { "X-Owner-Key": "smoke-owner-key-2468" } }).then(r => r.json());
  const text = JSON.stringify(audit.log || []);
  assert.ok(text.includes("/api/player/me/live-status"), "本人データ読取を監査記録");
  assert.ok(!text.includes(issued.code), "監査ログに本人確認コードを残さない");
  assert.ok(!text.includes("本人 一郎"), "監査ログに氏名を残さない");
});

test("(ac) 非公開大会と公開選手名簿はURL直打ちでも取得できない", async () => {
  const privateTournament = await fetch(BASE + "/api/tournaments", { method: "POST", headers: akhead,
    body: JSON.stringify({ name: "非公開検証", date: "2027-01-01" }) }).then(r => r.json());
  assert.ok(privateTournament.id, "非公開大会を作成");
  const hidden = await fetch(BASE + `/api/public/tournaments/${privateTournament.id}/matches`);
  assert.strictEqual(hidden.status, 404, "未公開大会の試合はID直打ちでも404");
  const people = await fetch(BASE + "/api/public/players?search=%E5%B1%B1%E7%94%B0");
  assert.strictEqual(people.status, 404, "公開選手検索は停止");
  const cross = await fetch(BASE + "/api/public/matches");
  assert.strictEqual(cross.status, 404, "公開横断試合検索は停止");

  const form = await fetch(BASE + `/entry/${privateTournament.id}`);
  assert.strictEqual(form.status, 404, "受付前の申込フォームは大会ID直打ちでも404");
  const formConfig = await fetch(BASE + `/api/tournaments/${privateTournament.id}/entry-form-config`);
  assert.strictEqual(formConfig.status, 404, "受付前のフォーム設定は大会ID直打ちでも404");
  const adminPreview = await fetch(BASE + `/entry/${privateTournament.id}`, { headers: akhead });
  assert.strictEqual(adminPreview.status, 200, "管理者だけは受付前フォームをプレビューできる");
});

test("(ad) 申込の後日修正・入金・参加料集計: 申込者は自分の申込だけ・連絡先は伏せ字、本部は締切後も修正できる", async () => {
  const t = await adminPost("/api/tournaments", { name: "後日修正", date: "2027-12-01" });
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 1,
    event_config: [{ name: "男子シングルス", type: "singles", fee: 700 }, { name: "高校男子シングルス", type: "singles", fee: 500 }] });
  const sub = await fetch(BASE + `/api/public/tournaments/${t.id}/submit-team-entry`, { method: "POST", headers: jhead,
    body: JSON.stringify({ team_name: "架空クラブ", contact_name: "担当 一郎", contact_tel: "0154-12-3456", contact_email: "tanto@example.com",
      entries: [{ event: "男子シングルス", type: "singles", name: "架空 太郎", team: "架空クラブ" }] }) }).then(r => r.json());
  assert.ok(sub.applicant_token, "申込番号が返る: " + JSON.stringify(sub).slice(0, 120));

  // 未認証は入れない
  assert.strictEqual((await fetch(BASE + "/api/applicant/edit-view")).status, 401, "申込者セッション無しは401");
  assert.ok([401, 503].includes((await fetch(BASE + `/api/tournaments/${t.id}/submissions`)).status), "申込の一覧は管理キー必須");

  const login = await fetch(BASE + "/api/auth/applicant/session", { method: "POST", headers: jhead, body: JSON.stringify({ token: sub.applicant_token }) });
  const ck = { ...jhead, Cookie: (login.headers.get("set-cookie") || "").split(";")[0], Origin: BASE };
  const noOrigin = { ...ck }; delete noOrigin.Origin;
  assert.strictEqual((await fetch(BASE + "/api/applicant/submission", { method: "POST", headers: noOrigin, body: "{}" })).status, 403,
    "Cookieで動く修正は同一サイトからのみ(CSRF対策)");
  const view = await fetch(BASE + "/api/applicant/edit-view", { headers: ck }).then(r => r.json());
  const vs = JSON.stringify(view);
  assert.ok(!vs.includes("0154-12-3456") && !vs.includes("tanto@example.com"), "申込者の修正画面に連絡先の生値を出さない");
  const ent = view.entries[0];
  const saved = await fetch(BASE + "/api/applicant/submission", { method: "POST", headers: ck,
    body: JSON.stringify({ entries: [{ entrant_id: ent.entry_id, event: "高校男子シングルス", name: "架空 二郎" }], reason: "記入ミス" }) }).then(r => r.json());
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.strictEqual(saved.view.counts.live, 1);
  assert.strictEqual(saved.view.money, undefined, "金額は画面に出さない(金銭の収受は扱わない)");
  const added = await fetch(BASE + "/api/applicant/submission", { method: "POST", headers: ck,
    body: JSON.stringify({ add: [{ event: "男子シングルス", name: "架空 追加", team: "架空クラブ" }] }) }).then(r => r.json());
  assert.ok(added.ok, JSON.stringify(added));
  assert.strictEqual(added.view.counts.live, 2, "修正画面から種目を追加できる");
  assert.strictEqual(added.view.entries.length, 2);
  // 本部が出場者を直接消すと履歴に残る
  const addedEnt = added.view.entries.find(e => e.name === "架空 追加");
  const del = await fetch(BASE + `/api/entrants/${addedEnt.entry_id}`, { method: "DELETE", headers: owhead });
  assert.strictEqual(del.status, 200);

  // 締切後: 申込者は選手を直せない、本部は直せる
  await adminPut(`/api/tournaments/${t.id}/entry-settings`, { entries_open: 0 });
  const ng = await fetch(BASE + "/api/applicant/submission", { method: "POST", headers: ck,
    body: JSON.stringify({ entries: [{ entrant_id: ent.entry_id, name: "架空 三郎" }] }) });
  assert.strictEqual(ng.status, 400, "締切後の選手変更は申込者には不可");
  const sid = view.submission.id;
  const adm = await adminPut(`/api/submissions/${sid}`, { entries: [{ entrant_id: ent.entry_id, name: "架空 三郎" }], reason: "電話依頼" });
  assert.ok(adm.ok, JSON.stringify(adm));

  const payRes = await fetch(BASE + `/api/submissions/${sid}/payment`, { method: "POST", headers: akhead, body: JSON.stringify({ status: "paid" }) });
  assert.ok(payRes.status >= 400, "入金記録のAPIは廃止(金銭の収受は扱わない)");
  const list = await fetch(BASE + `/api/tournaments/${t.id}/submissions`, { headers: akhead }).then(r => r.json());
  assert.strictEqual(list.rows.length, 1);
  assert.strictEqual(list.rows[0].entries, 1);
  assert.ok(!/billed|paid_amount|balance/.test(JSON.stringify(list)), "一覧に金額を出さない");
  const ch = await fetch(BASE + `/api/tournaments/${t.id}/entry-changes`, { headers: akhead }).then(r => r.json());
  assert.ok(ch.items.some(i => i.kind === "edit" && i.actor === "applicant"), "履歴に残る");
  assert.ok(ch.items.some(i => i.kind === "add") && ch.items.some(i => i.kind === "delete" && i.actor === "admin"), "追加・本部の削除も履歴に残る");
  assert.ok(!JSON.stringify(ch).includes("0154-12-3456"), "履歴に連絡先の値は残さない");
});
