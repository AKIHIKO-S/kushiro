// 申込集計モード: 閉じる入口と残す入口の回帰テスト。
//
// 守らせる不変条件:
//   ① モードは 環境変数 > 管理画面で選んだ値 > 既定 entry の順に決まる
//   ② 閉じる機能(組合せ・試合・観戦・表彰・統計・監督/審判)の API は通さない
//   ③ 申込・後日修正・選手DBの API は通す
//   ④ 申込者が使う画面の fetch 先と、管理画面の残す操作の API がすべて通る
//   ⑤ server.js の全 API のうち申込集計モードで通るものが、下の一覧と一致する(新しい入口の持ち込みを検知)
// 実行: node --test test/app-mode.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("node:child_process");
const M = require("../app-mode");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

test("モードの決定順: 環境変数 > 保存値 > 既定(entry)。不正値は無視する", () => {
  assert.strictEqual(M.resolveMode(undefined, null), "entry");
  assert.strictEqual(M.resolveMode(undefined, "full"), "full");
  assert.strictEqual(M.resolveMode("entry", "full"), "entry");
  assert.strictEqual(M.resolveMode("full", "entry"), "full");
  assert.strictEqual(M.resolveMode("x", "y"), "entry");
});

test("閉じる機能の API は通さない", () => {
  const hidden = [
    ["POST", "/api/tournaments/t1/bracket/generate"], ["GET", "/api/tournaments/t1/bracket/sheet"],
    ["POST", "/api/tournaments/t1/bracket/import-xlsx"], ["DELETE", "/api/tournaments/t1/brackets"],
    ["POST", "/api/tournaments/t1/league/generate"], ["POST", "/api/tournaments/t1/kumiawase/upload"],
    ["GET", "/api/tournaments/t1/matches"], ["POST", "/api/matches/m1/finish"], ["POST", "/api/matches/m1/correct"],
    ["POST", "/api/matches/m1/referee"], ["PUT", "/api/matches/m1/referee-required"], ["POST", "/api/matches/m1/confirm-result"],
    ["GET", "/api/tournaments/t1/team-rosters"],
    ["GET", "/api/tournaments/t1/best8"],
    ["GET", "/api/tournaments/t1/standings.xlsx"], ["GET", "/api/tournaments/t1/match-cards.xlsx"],
    ["GET", "/api/tournaments/t1/receipts.html"],
    ["GET", "/api/stats"], ["GET", "/api/public/stats"], ["GET", "/api/public/stats/breakdowns"], ["GET", "/api/public/tournaments"],
    ["GET", "/api/public/tournaments/t1"], ["GET", "/api/public/tournaments/t1/live"], ["GET", "/api/public/tournaments/t1/matches"],
    ["GET", "/api/public/tournaments/t1/ops-stream"], ["GET", "/api/public/tournaments/t1/bracket/export.xlsx"],
    ["GET", "/api/public/tournaments/t1/entrants"], ["GET", "/api/ref/state"], ["POST", "/api/ref/session"],
    ["POST", "/api/auth/coach/session"], ["POST", "/api/auth/player/session"], ["GET", "/api/coach/dashboard"],
    ["GET", "/api/auth/applicant/recover"],
    ["POST", "/api/push/subscribe"], ["GET", "/api/admin/coaches"], ["POST", "/api/admin/push/broadcast"],
    ["POST", "/api/players/p1/match-records"], ["DELETE", "/api/match-records/m1"], ["POST", "/api/players/p1/achievements"], ["POST", "/api/players/p1/access-code"],
    ["PUT", "/api/tournaments/t1/entries/e1/seed"], ["PUT", "/api/tournaments/t1/entries/e1/entry-round"],
    ["DELETE", "/api/tournaments/t1/entrants"], ["POST", "/api/tournaments/t1/entrants/upload-excel"],
    ["PUT", "/api/entrants/e1/bracket-number"],
  ];
  hidden.forEach(([m, p]) => assert.strictEqual(M.isApiAllowedInEntryMode(m, p), false, m + " " + p));
});

test("申込・後日修正・選手DBの API は通す", () => {
  const kept = [
    ["GET", "/api/players/teams-without-branch"], ["POST", "/api/players/branches-by-team"],
    ["GET", "/api/app-mode"], ["GET", "/api/health"], ["GET", "/api/auth/session"], ["POST", "/api/auth/admin/session"],
    ["POST", "/api/auth/owner/session"], ["POST", "/api/auth/admin/register"], ["POST", "/api/auth/applicant/session"], ["PUT", "/api/app-mode"],
    ["POST", "/api/auth/applicant/recover"],
    ["GET", "/api/tournaments"], ["POST", "/api/tournaments"], ["GET", "/api/tournaments/t1"], ["PUT", "/api/tournaments/t1"],
    ["DELETE", "/api/tournaments/t1"], ["GET", "/api/tournaments/t1/submissions"], ["GET", "/api/tournaments/t1/entry-changes"],
    ["GET", "/api/tournaments/t1/entries"], ["PUT", "/api/tournaments/t1/entries/e1/status"], ["POST", "/api/tournaments/t1/entries/e1/fix"],
    ["GET", "/api/tournaments/t1/desk/manual"], ["POST", "/api/tournaments/t1/desk/manual"],
    ["GET", "/api/tournaments/t1/reception.html"],
    ["GET", "/api/tournaments/t1/entry-issues"], ["POST", "/api/tournaments/t1/entry-issues/bulk-fix"],
    ["PUT", "/api/tournaments/t1/entry-settings"], ["POST", "/api/tournaments/t1/entry-settings/copy"],
    ["GET", "/api/tournaments/t1/applicants.xlsx"], ["GET", "/api/tournaments/t1/aggregation.xlsx"],
    ["GET", "/api/tournaments/t1/entry-form-config"],
    ["POST", "/api/public/tournaments/t1/submit-team-entry"], ["GET", "/api/public/open-tournaments"],
    ["GET", "/api/applicant/edit-view"], ["POST", "/api/applicant/submission"], ["GET", "/api/applicant/me"],
    ["GET", "/api/submissions/s1/edit-view"], ["PUT", "/api/submissions/s1"],
    ["POST", "/api/submissions/s1/mail-resend"],
    ["GET", "/api/entrants/e1"], ["PUT", "/api/entrants/e1"], ["DELETE", "/api/entrants/e1"], ["PUT", "/api/entrants/e1/link"],
    ["GET", "/api/players"], ["PUT", "/api/players/p1"], ["POST", "/api/players/p1/merge"], ["GET", "/api/player-merge/candidates"],
    ["GET", "/api/players/p1/affiliations"], ["POST", "/api/affiliations/a1/end"], ["GET", "/api/registered-teams"],
    ["GET", "/api/players/p1/match-records"],
    ["POST", "/api/admin/snapshots/restore"], ["GET", "/api/owner/db-download"],
    ["GET", "/api/admin/historical-ledgers/t1"], ["POST", "/api/admin/historical-ledgers/t1/matches"],
    ["POST", "/api/admin/historical-ledgers/t1/decisions"], ["POST", "/api/admin/historical-ledgers/t1/matches/m1/void"],
    ["POST", "/api/public/tournaments/t1/suggest-ticket"], ["GET", "/api/public/tournaments/t1/suggest/teams"], ["GET", "/api/public/tournaments/t1/suggest/players"],
    ["GET", "/api/tournaments/t1/sheet-backup"], ["POST", "/api/tournaments/t1/sheet-backup/resend"],
    // 台の割り当て(進行管理のうちコート配置・呼ぶ・戻すだけ)
    ["GET", "/api/tournaments/t1/operations"], ["PUT", "/api/tournaments/t1/court-layout"],
    ["POST", "/api/matches/m1/call"], ["POST", "/api/matches/m1/uncall"], ["GET", "/api/public/tournaments/t1/ops-version"],
  ];
  kept.forEach(([m, p]) => assert.strictEqual(M.isApiAllowedInEntryMode(m, p), true, m + " " + p));
});

test("公開画面: 閲覧・観戦・審判・埋込・トップは閉じ、申込と画面の部品は残す", () => {
  ["/", "/viewer", "/viewer/", "/viewer/index.html", "/viewer/live", "/viewer/live/index.html", "/ref", "/ref/"]
    .forEach(p => assert.strictEqual(M.isHiddenPageInEntryMode(p), true, p));
  // Express の経路は大文字小文字を区別しないので、書き方を変えてもすり抜けない
  ["/VIEWER", "/Viewer/live/", "/Ref/"].forEach(p => assert.strictEqual(M.isHiddenPageInEntryMode(p), true, p));
  ["/entry", "/entry/t1", "/entry/status", "/admin", "/admin/", "/viewer/sw.js", "/viewer/manifest.webmanifest", "/shared/common.js", "/viewerx"]
    .forEach(p => assert.strictEqual(M.isHiddenPageInEntryMode(p), false, p));
});

test("申込者の画面と修正部品が呼ぶ API はすべて通る", () => {
  assert.ok(M.isApiAllowedInEntryMode("POST", "/api/public/tournaments/abc/submit-team-entry"));
  assert.equal(M.isApiAllowedInEntryMode("POST", "/api/public/tournaments/abc/entry"), false);
  assert.ok(M.isApiAllowedInEntryMode("POST", "/api/public/match-paper/test"));
  for (const action of ["open", "report"]) {
    assert.equal(M.isApiAllowedInEntryMode("POST", "/api/public/match-paper/" + action), false);
  }
  ["entry_form.js", "public/shared/submission-editor.js"].forEach(f => {
    const urls = read(f).match(/\/api\/[a-z][a-zA-Z0-9_\-/]*/g) || [];
    urls.filter(u => !u.endsWith("/")).forEach(u => {
      const concrete = u === "/api/applicant" ? "/api/applicant/me" : u;
      assert.ok(M.isApiAllowedInEntryMode("POST", concrete) || M.isApiAllowedInEntryMode("GET", concrete), f + ": " + u);
    });
  });
});

test("公開閲覧の大会申込は受付番号付きフォームだけへ進む", () => {
  const viewer = read("public/viewer/index.html");
  assert.match(viewer, /href: `\/entry\/\$\{encodeURIComponent\(t\.id\)\}`/);
  assert.doesNotMatch(viewer, /EN\.openForm|api\.post\(`\/api\/public\/tournaments\/\$\{t\.id\}\/entry`/);
});

test("Express が登録した API を分類: 申込集計モードで通る入口は承認済みの一覧と一致する", () => {
  // サーバーには接続せず、空のインメモリDBで登録された経路だけを調べる。
  const inventory = spawnSync(process.execPath, ["-e", String.raw`
    const { app } = require("./server");
    const routes = app._router.stack.map(layer => {
      if (layer.handle.stack) throw new Error("子ルーターの登録経路も検査対象に加えてください");
      if (!layer.route) return null;
      return {
        paths: [].concat(layer.route.path).map(routePath => ({
          path: String(routePath), pattern: routePath instanceof RegExp,
        })),
        methods: Object.keys(layer.route.methods).filter(method => layer.route.methods[method]),
      };
    }).filter(Boolean);
    require("node:fs").writeFileSync(3, JSON.stringify(routes));
  `], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, DB_PATH: ":memory:", KTTA_APP_MODE: "entry" },
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe", "pipe"],
    timeout: 30000,
  });
  assert.ifError(inventory.error);
  assert.strictEqual(inventory.status, 0, inventory.stderr);

  const found = new Set();
  for (const { paths, methods } of JSON.parse(inventory.output[3])) {
    for (const { path: routePath, pattern } of paths) {
      // 既存の .env 拒否経路は API ではない。新しい正規表現の経路は見落とさず個別に確認する。
      if (pattern) {
        assert.strictEqual(routePath, String.raw`/^\/(?:\.env(?:\..*)?|[^/]+\.env)$/i`,
          "正規表現の経路を検査対象に加えるか確認してください");
        continue;
      }
      if (!/^\/api(?:\/|$)/i.test(routePath)) continue;
      assert.match(routePath, /^\/api(?:\/(?:[a-z0-9._-]+|:[a-z0-9_]+))*$/i,
        "新しい経路パターンに対応する検査用URLを指定してください");
      const concrete = routePath.replace(/:[a-z0-9_]+/gi, "x1");
      for (const registered of methods) {
        const method = registered.toUpperCase();
        if (M.isApiAllowedInEntryMode(method, concrete)) found.add(method + " " + routePath);
      }
    }
  }
  const approved = new Set(JSON.parse(read("test/fixtures/app-mode-entry-routes.json")));
  assert.deepStrictEqual({
    added: [...found].filter(route => !approved.has(route)).sort(),
    removed: [...approved].filter(route => !found.has(route)).sort(),
  }, { added: [], removed: [] },
    "申込集計モードで通る API が変わりました。意図した変更なら test/fixtures/app-mode-entry-routes.json を更新してください");
});

// ── 実サーバで通す(環境変数を外し、既定と管理画面の切替を確かめる) ──
const os = require("os");
test("実サーバ: 既定は申込集計モード。閉じた入口は案内され、申込→修正が通り、オーナーが元に戻せる", async (t) => {
  const PORT = 3977, BASE = `http://127.0.0.1:${PORT}`, ADMIN = "am-admin-test-key", OWNER = "am-owner-test-key";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-appmode-"));
  const env = { ...process.env, PORT: String(PORT), ADMIN_KEY: ADMIN, OWNER_KEY: OWNER, DB_PATH: path.join(dir, "t.db"), SNAPSHOT_DIR: path.join(dir, "snap") };
  // _setup.js が子プロセスでも full を入れるので、NODE_OPTIONS ごと外して既定の動きを見る
  delete env.KTTA_APP_MODE;
  delete env.NODE_OPTIONS;
  const srv = spawn(process.execPath, ["server.js"], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  t.after(() => { srv.kill("SIGKILL"); fs.rmSync(dir, { recursive: true, force: true }); });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { up = (await fetch(BASE + "/api/health")).ok; } catch (e) {}
    if (!up) await new Promise(r => setTimeout(r, 150));
  }
  assert.ok(up, "サーバが起動する");
  const noFollow = (p) => fetch(BASE + p, { redirect: "manual" });
  const adm = { "Content-Type": "application/json", "X-Admin-Key": ADMIN };

  assert.deepStrictEqual(await fetch(BASE + "/api/app-mode").then(r => r.json()), { mode: "entry", locked: false });
  for (const p of ["/", "/viewer", "/viewer/live/?t=x", "/ref/", "/no-such-page"]) {
    const r = await noFollow(p);
    assert.strictEqual(r.status, 302, p);
    assert.strictEqual(r.headers.get("location"), "/entry", p);
  }
  const hidden = await fetch(BASE + "/api/public/tournaments");
  assert.strictEqual(hidden.status, 404);
  assert.strictEqual((await hidden.json()).app_mode, "entry");
  for (const p of ["/API/public/tournaments", "/Api/tournaments/x/bracket/sheet"]) {
    assert.strictEqual((await fetch(BASE + p)).status, 404, p);
  }
  assert.strictEqual((await noFollow("/VIEWER/live/")).headers.get("location"), "/entry");
  assert.strictEqual((await fetch(BASE + "/admin")).status, 200, "管理画面は開ける");
  assert.strictEqual((await fetch(BASE + "/api/tournaments/x/bracket/generate", { method: "POST", headers: adm, body: "{}" })).status, 404);

  // 大会作成 → 申込 → 申込者の修正 → 本部の一覧
  const c = await fetch(BASE + "/api/tournaments", { method: "POST", headers: adm, body: JSON.stringify({ name: "モード検証大会", date: "2099-09-01", venue: "架空会場" }) }).then(r => r.json());
  assert.ok(c.id, JSON.stringify(c));
  const es = await fetch(BASE + `/api/tournaments/${c.id}/entry-settings`, { method: "PUT", headers: adm,
    body: JSON.stringify({ entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 700 }] }) });
  assert.strictEqual(es.status, 200);
  const oldEndpoint = `/api/public/tournaments/${c.id}/entry`;
  assert.strictEqual((await fetch(BASE + oldEndpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "旧経路 太郎", events: ["男子シングルス"] }) })).status, 404,
    "旧公開申込APIは受付しない");
  const land = await fetch(BASE + "/entry").then(r => r.text());
  assert.match(land, /モード検証大会/);
  assert.ok(land.includes(`/entry/${c.id}`));
  assert.strictEqual((await fetch(BASE + `/entry/${c.id}`)).status, 200, "申込フォームは開ける");
  const sub = await fetch(BASE + `/api/public/tournaments/${c.id}/submit-team-entry`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ team_name: "架空クラブ", contact_name: "担当 一郎", contact_tel: "0154-12-3456", contact_email: "tanto@example.com",
      entries: [{ event: "男子シングルス", type: "singles", name: "架空 太郎", team: "架空クラブ" }] }) }).then(r => r.json());
  assert.ok(sub.applicant_token, JSON.stringify(sub).slice(0, 160));
  const login = await fetch(BASE + "/api/auth/applicant/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: sub.applicant_token }) });
  const ck = { "Content-Type": "application/json", Cookie: (login.headers.get("set-cookie") || "").split(";")[0], Origin: BASE };
  const view = await fetch(BASE + "/api/applicant/edit-view", { headers: ck }).then(r => r.json());
  const saved = await fetch(BASE + "/api/applicant/submission", { method: "POST", headers: ck,
    body: JSON.stringify({ entries: [{ entrant_id: view.entries[0].entry_id, name: "架空 二郎" }], reason: "記入ミス" }) }).then(r => r.json());
  assert.ok(saved.ok, JSON.stringify(saved));
  const list = await fetch(BASE + `/api/tournaments/${c.id}/submissions`, { headers: adm }).then(r => r.json());
  assert.strictEqual(list.rows.length, 1);

  // ログインしている運営担当者はデータを維持したままモードを切り替えられる
  assert.ok([401, 403].includes((await fetch(BASE + "/api/app-mode", { method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"mode":"full"}' })).status), "ログインなしでは切り替えられない");
  const own = { ...adm, "X-Owner-Key": OWNER };
  const teamCandidates = BASE + "/api/players/rename-team/candidates";
  for (const headers of [{}, adm]) {
    assert.ok([401, 403].includes((await fetch(teamCandidates, { headers })).status));
  }
  const teamCandidateResponse = await fetch(teamCandidates, { headers: own });
  assert.equal(teamCandidateResponse.status, 200);
  assert.equal(teamCandidateResponse.headers.get("cache-control"), "no-store");
  assert.ok(Array.isArray((await teamCandidateResponse.json()).groups));
  const ledgerURL = BASE + "/api/admin/historical-ledgers/" + c.id;
  const event = "照合候補テスト";
  assert.strictEqual((await fetch(ledgerURL + "/roster", {method:"POST",headers:{...own,Origin:BASE},
    body:JSON.stringify({event,roster:[{slot:1,name:"合成確認者",team:""},{slot:2,name:"対戦試験者",team:""}]})})).status,201);
  const suggestionURL = ledgerURL + "/identity-candidates?" + new URLSearchParams({event,slot:1});
  assert.ok([401,403].includes((await fetch(suggestionURL,{headers:adm})).status));
  const indexURL=BASE+"/api/admin/historical-ledgers";
  assert.ok([401,403].includes((await fetch(indexURL)).status));
  const index=await fetch(indexURL,{headers:adm});
  assert.equal(index.status,200);
  assert.equal(index.headers.get("cache-control"),"no-store");
  const overview=await index.json();
  assert.equal(overview.items.find(t=>t.id===c.id).events.find(e=>e.event===event).people,2);
  assert.doesNotMatch(JSON.stringify(overview),/合成確認者|対戦試験者/);
  // まとめて照合する人の一覧は氏名を含むので、確認も保存も上級管理者だけ。確認では保存しない。
  const past=[];
  for(const [i,date] of ["2019-05-01","2020-05-01"].entries()) {
    const t=await fetch(BASE+"/api/tournaments",{method:"POST",headers:adm,body:JSON.stringify({name:"まとめて照合 "+date,date})}).then(r=>r.json());
    const p=i?null:await fetch(BASE+"/api/players",{method:"POST",headers:adm,body:JSON.stringify({name:"照合 架空人",team:"架空照合クラブ"})}).then(r=>r.json());
    past.push({t,p});
    const url=BASE+"/api/admin/historical-ledgers/"+t.id;
    assert.strictEqual((await fetch(url+"/roster",{method:"POST",headers:{...own,Origin:BASE},body:JSON.stringify({event,
      roster:[{slot:1,name:"照合 架空人",team:"架空照合クラブ",...(p?{player_id:p.id}:{})},{slot:2,name:"対戦 試験者",team:"架空照合クラブ"}]})})).status,201);
  }
  const peopleOf=(headers,body={})=>fetch(indexURL+"/people",{method:"POST",headers,body:JSON.stringify(body)});
  assert.ok([401,403].includes((await peopleOf({"Content-Type":"application/json",Origin:BASE})).status));
  assert.ok([401,403].includes((await peopleOf({...adm,Origin:BASE})).status));
  assert.equal((await peopleOf({...own,Origin:"https://example.com"})).status,403);
  const review=await peopleOf({...own,Origin:BASE});
  assert.equal(review.headers.get("cache-control"),"no-store");
  const listed=await review.json();
  assert.deepEqual(listed.links.map(l=>[l.tid,l.number,l.evidence.day]),[[past[1].t.id,past[0].p.player_no,"2019-05-01"]]);
  const link=body=>peopleOf({...own,Origin:BASE},{attested:true,token:listed.token,...body});
  assert.equal((await link({token:"古い確認"})).status,400);
  assert.equal((await link({except:[past[0].p.id]})).status,400,"全員を外したら保存しない");
  assert.equal((await peopleOf({...own,Origin:BASE}).then(r=>r.json())).links.length,1);
  assert.deepEqual(await link({}).then(r=>r.json()),{people:1,slots:1,tournaments:1});
  assert.equal((await link({})).status,400,"同じ確認をもう一度送っても保存しない");
  // 確かめた一覧（Excel）の登録も上級管理者だけ。確認では保存せず、保存の直前に自動でバックアップを取る。
  const XLSX=require("xlsx"), listBook=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(listBook,XLSX.utils.aoa_to_sheet([["登録","候補番号","氏名","性別","選手ID"],["○","1","対戦 試験者","",""]]),"選手");
  XLSX.utils.book_append_sheet(listBook,XLSX.utils.aoa_to_sheet([["候補番号","大会ID","種目","出場枠","出場位置","氏名","当時の所属"],
    ...past.map(({t})=>["1",t.id,event,2,"本人","対戦 試験者","架空照合クラブ"])]),"出場枠");
  const listFile=XLSX.write(listBook,{type:"buffer",bookType:"xlsx"}), backups=()=>fs.readdirSync(path.join(dir,"snap")).length;
  const sendList=({"Content-Type":_,...headers},fields={},file=listFile)=>{
    const body=new FormData();
    body.append("file",new Blob([file]),"list.xlsx");
    for(const [name,value] of Object.entries(fields))body.append(name,value);
    return fetch(indexURL+"/people-list",{method:"POST",headers,body});
  };
  assert.ok([401,403].includes((await sendList({Origin:BASE})).status));
  assert.ok([401,403].includes((await sendList({...adm,Origin:BASE})).status));
  assert.equal((await sendList({...own,Origin:"https://example.com"})).status,403);
  const broken=await sendList({...own,Origin:BASE},{},Buffer.from("氏名,所属"));
  assert.equal(broken.status,400);
  assert.match((await broken.json()).error,/シートがありません/);
  const kept=backups(), proposal=await sendList({...own,Origin:BASE}).then(r=>r.json());
  assert.deepEqual([proposal.people.map(p=>[p.name,p.id,p.links.length]),proposal.held],[[["対戦 試験者",null,2]],[]]);
  assert.equal(backups(),kept);
  assert.equal((await sendList({...own,Origin:BASE},{attested:"true",token:"古い確認"})).status,400);
  const beforeSave=backups();
  assert.deepEqual(await sendList({...own,Origin:BASE},{attested:"true",token:proposal.token,except:"[]"}).then(r=>r.json()),{people:1,slots:2,tournaments:2,created:1});
  assert.equal(backups(),beforeSave+1);
  assert.deepEqual((await sendList({...own,Origin:BASE}).then(r=>r.json())).people,[],"同じ一覧を読み直しても二重に登録しない");
  const suggestions = await fetch(suggestionURL,{headers:own});
  assert.strictEqual(suggestions.status,200);
  assert.strictEqual(suggestions.headers.get("cache-control"),"no-store");
  assert.deepStrictEqual(await suggestions.json(),{first:[],partner:[],first_number:"",partner_number:"",
    guidance:{first:{source:"",hold:"氏名が一致する候補がありません。旧姓・旧字や読取結果を確認してください。"}},
    registration:{first:{allowed:true,review:""},partner:{allowed:false,review:""}}});
  assert.strictEqual((await fetch(suggestionURL.replace(/slot=1$/,"slot=2.5"),{headers:own})).status,404);
  const lookupEvent = "男子ダブルス・氏名検索";
  const lookupHeaders = {...own,Origin:BASE};
  assert.strictEqual((await fetch(ledgerURL+"/roster",{method:"POST",headers:lookupHeaders,body:JSON.stringify({
    event:lookupEvent,roster:[{slot:163,name:"氏名要確認（枠163）",team:"架空北",partner_name:"氏名要確認（相方）",partner_team:"架空南"},
      {slot:164,name:"氏名要確認（枠164）",team:"架空東",partner_name:"氏名要確認（別の相方）",partner_team:"架空東"}]
  })})).status,201);
  const lookup = (query, role="first", headers=lookupHeaders, event=lookupEvent, slot=163) => fetch(ledgerURL+"/identity-candidates", {
    method:"POST",headers,body:JSON.stringify({event,slot,role,query}),
  });
  const people = [];
  for (const [name,furigana,team] of [["森 架空","もり かくう","架空北"],["森 架空","もり かくう","架空南"],["泉 例示","いずみ れいじ","架空南"]]) {
    people.push(await fetch(BASE+"/api/players",{method:"POST",headers:adm,body:JSON.stringify({name,furigana,team})}).then(r=>r.json()));
  }
  assert.ok([401,403].includes((await lookup("森","first",{...adm,Origin:BASE})).status));
  assert.equal((await lookup("森","first",{...lookupHeaders,Origin:"https://example.com"})).status,403);
  assert.equal((await lookup("森","partner",lookupHeaders,event,1)).status,404);
  assert.deepEqual(await lookup("　 ").then(r=>r.json()),{items:[]});
  const lookupResponse=await lookup("森");
  assert.equal(lookupResponse.headers.get("cache-control"),"no-store");
  assert.deepEqual((await lookupResponse.json()).items,people.slice(0,2).map(p=>({
    number:p.player_no,name:p.name,furigana:p.furigana,team:p.team,
  })));
  assert.equal((await lookup("イズミ","partner").then(r=>r.json())).items[0].number,people[2].player_no);
  const readLookupLedger=()=>fetch(ledgerURL+"?"+new URLSearchParams({event:lookupEvent}),{headers:own}).then(r=>r.json());
  assert.equal((await readLookupLedger()).slots[0].identity_pending,true);
  const identity={event:lookupEvent,slot:163,number:people[0].player_no,partner_number:people[2].player_no};
  const saveLookup=(data)=>fetch(ledgerURL+"/identity",{method:"POST",headers:lookupHeaders,body:JSON.stringify(data)}).then(r=>r.json());
  assert.deepEqual((await saveLookup({...identity,preview:true})).partner,{name:people[2].name,team:people[2].team});
  assert.equal((await readLookupLedger()).slots[0].identity_pending,true);
  const linked=(await saveLookup(identity)).slots[0];
  assert.deepEqual([linked.player_id,linked.partner_player_id],[people[0].id,people[2].id]);
  assert.equal((await lookup("森").then(r=>r.json())).items.length,2,"照合済みでも訂正先を検索できる");
  const revised={...identity,number:people[1].player_no,replace_identity:true};
  const revision=await saveLookup({...revised,preview:true});
  assert.ok(revision.replacing);
  assert.match((await saveLookup(revised)).error,/もう一度/);
  assert.equal((await saveLookup({...revised,attested:true,identity_token:revision.identity_token})).slots[0].player_id,people[1].id);
  const all = await Promise.all(["戦績確認甲","戦績確認乙"].map(name=>fetch(BASE+"/api/players",{
    method:"POST",headers:adm,body:JSON.stringify({name})
  }).then(r=>r.json())));
  assert.ok(all.every(p=>p.id));
  const historyEvent = "試合履歴表示テスト";
  const historyHeaders = {...own,Origin:BASE};
  assert.strictEqual((await fetch(ledgerURL+"/roster",{method:"POST",headers:historyHeaders,body:JSON.stringify({
    event:historyEvent,roster:all.map((p,i)=>({slot:i+1,name:p.name,team:"",player_id:p.id}))
  })})).status,201);
  // 台帳は既定モードでも開けること。確認状態はログインした管理者に、一括処理はオーナーに限る。
  const jtta = BASE + "/api/players/" + all[0].id + "/jtta";
  const summary = BASE + "/api/players/jtta-summary";
  for (const url of [summary, jtta]) {
    assert.ok([401, 403].includes((await fetch(url)).status));
    const result = await fetch(url, { headers: adm });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
  }
  const update = await fetch(jtta, { method: "PUT", headers: adm,
    body: JSON.stringify({ jtta_id: "000000001", verified: true }) });
  assert.equal(update.status, 200);
  assert.equal((await update.json()).jtta.jtta_id, "000000001");
  assert.ok((await fetch(summary, { headers: adm }).then(r => r.json())).verified.includes(all[0].id));
  const bulk = await fetch(BASE + "/api/players/jtta/import", { method: "POST", headers: adm, body: "{}" });
  assert.ok([401, 403].includes(bulk.status));
  const urlPlayer = BASE + "/api/players/" + all[0].id;
  const urlLedger = urlPlayer + "/match-records?view=ledger";
  assert.ok([401, 403].includes((await fetch(urlLedger)).status));
  const detail = await fetch(urlLedger, { headers: adm });
  assert.equal(detail.headers.get("cache-control"), "no-store");
  const ledgerView = await detail.json();
  assert.deepEqual(Object.keys(ledgerView.player).sort(), ["branch","category","furigana","gender","id","name","player_no","team"]);
  assert.equal(ledgerView.player.id, all[0].id);
  assert.deepEqual(ledgerView.matches, []);
  assert.ok(Array.isArray(ledgerView.affiliations));
  assert.ok(!JSON.stringify(ledgerView).includes("000000001"));
  const historyPath="/api/players/"+all[0].id+"/match-records";
  assert.strictEqual((await fetch(BASE+historyPath,{headers:adm})).status,200);
  assert.deepStrictEqual(await fetch(BASE+historyPath,{headers:adm}).then(r=>r.json()),[]);
  const match=await fetch(ledgerURL+"/matches",{method:"POST",headers:historyHeaders,body:JSON.stringify({
    event:historyEvent,round:"1回戦",winner_slot:1,loser_slot:2,kind:"played",evidence:"合成資料を確認"
  })});
  assert.strictEqual(match.status,201);
  const savedMatch=await match.json();
  const matchLookup=(headers,extra={})=>fetch(ledgerURL+"/identity-candidates",{method:"POST",headers,
    body:JSON.stringify({event:historyEvent,match_id:savedMatch.id,side:"winner",index:0,query:"森",...extra})});
  assert.ok([401,403].includes((await matchLookup({...adm,Origin:BASE})).status));
  assert.equal((await matchLookup({...historyHeaders,Origin:"https://example.com"})).status,403);
  assert.equal((await matchLookup(historyHeaders,{match_id:"missing"})).status,404);
  assert.equal((await matchLookup(historyHeaders,{side:"loser",index:1})).status,404);
  const matchedCandidates=await matchLookup(historyHeaders);
  assert.equal(matchedCandidates.headers.get("cache-control"),"no-store");
  assert.equal((await matchedCandidates.json()).items.length,2);
  for (const p of all) {
    const url=BASE+"/api/players/"+p.id+"/match-records";
    const r=await fetch(url,{headers:adm});
    assert.strictEqual(r.headers.get("cache-control"),"no-store");
    assert.ok((await r.json()).some(m=>m.id===savedMatch.id&&m.public_player_history===0));
    const concise = await fetch(url + "?view=ledger", { headers: adm }).then(v => v.json());
    const played = concise.matches.find(m => m.id === savedMatch.id);
    assert.equal(played.status, "completed");
    assert.deepEqual([played.winner_name, played.loser_name], all.map(v => v.name));
    assert.ok(!("evidence" in played) && !("sets_json" in played));
    assert.strictEqual((await fetch(url)).status,401);
    assert.strictEqual((await fetch(url,{method:"POST",headers:adm,body:"{}"})).status,404);
  }
  const reviewEvent="登録済み試合の新規発番検証";
  const reviewMatch="synthetic-match-review";
  const sql=new (require("better-sqlite3"))(env.DB_PATH);
  try {
    sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,
      winner_id,winner_name,winner_team,loser_name,loser_team,winner_sets,loser_sets)
      VALUES(?,?,?,'1回戦',1,'completed','historical_pdf',?,?,? ,?,?,3,1)`)
      .run(reviewMatch,c.id,reviewEvent,all[0].id,all[0].name,"架空西",all[1].name,"架空東");
    const reviewURL=ledgerURL+"/matches/"+reviewMatch+"/review";
    const reviewQuery=reviewURL+"?"+new URLSearchParams({event:reviewEvent});
    assert.ok([401,403].includes((await fetch(reviewQuery,{headers:adm})).status));
    const getReview=()=>fetch(reviewQuery,{headers:own}).then(r=>r.json());
    const postReview=(data)=>fetch(reviewURL,{method:"POST",headers:historyHeaders,body:JSON.stringify(data)}).then(r=>r.json());
    const review=await getReview();
    assert.equal(review.sides.winner[0].can_create,false);
    const loser=review.sides.loser[0];
    assert.equal(loser.can_create,true);
    assert.ok(loser.candidates.some(p=>p.number===all[1].player_no));
    assert.match(loser.candidate_review,/^[a-f0-9]{64}$/);
    const input={event:reviewEvent,winner_side:"winner"};
    const existing=await postReview({...input,sides:{loser:[{number:all[1].player_no}]},preview:true});
    assert.equal(existing.loser_players[0].id,all[1].id);
    const create=(candidate_review,extra)=>postReview({...input,sides:{loser:[{create:true,candidate_review}]},...extra});
    assert.equal((await create("",{preview:true})).code,"historical_identity_candidate");
    const first=await create(loser.candidate_review,{preview:true});
    assert.equal(first.loser_players[0].new_profile.team,"架空東");
    assert.equal(sql.prepare("SELECT loser_id FROM matches WHERE id=?").get(reviewMatch).loser_id,null);
    const additional=await fetch(BASE+"/api/players",{
      method:"POST",headers:adm,body:JSON.stringify({name:all[1].name,team:"別の架空所属"})
    }).then(r=>r.json());
    assert.ok(additional.id);
    const stale=await create(loser.candidate_review,{token:first.token,attested:true});
    assert.equal(stale.code,"historical_identity_candidate");
    assert.equal(stale.side,"loser");
    assert.equal(stale.index,0);
    const refresh=(await getReview()).sides.loser[0].candidate_review;
    assert.notEqual(refresh,loser.candidate_review);
    const latest=await create(refresh,{preview:true});
    const linked=await create(refresh,{token:latest.token,attested:true});
    const created=linked.created_players[0];
    const player=sql.prepare("SELECT id,player_no,team,historical_roster_private FROM players WHERE player_no=?").get(created.number);
    assert.match(player.player_no,/^\d{6}$/);
    assert.notEqual(player.id,all[1].id);
    assert.equal(player.team,"架空東");
    assert.equal(player.historical_roster_private,1);
    const result=sql.prepare("SELECT winner_id,loser_id,winner_sets,loser_sets,public_player_history FROM matches WHERE id=?").get(reviewMatch);
    assert.deepStrictEqual(result,{winner_id:all[0].id,loser_id:player.id,winner_sets:3,loser_sets:1,public_player_history:0});
    assert.ok((await create(refresh,{token:latest.token,attested:true})).error,"同じ内容を再送しても新規登録しない");
  } finally {
    sql.close();
  }
  const batchEvent = "まとめ入力の権限検証";
  assert.equal((await fetch(ledgerURL+"/roster",{method:"POST",headers:historyHeaders,body:JSON.stringify({
    event:batchEvent,roster:all.map((p,i)=>({slot:i+1,name:p.name,team:"",player_id:p.id})),
    candidates:[{round:"決勝",slot_a:1,slot_b:2,source:"原本p.1。勝者枠1。"}]
  })})).status,201);
  const batchPayload={event:batchEvent,batch:[{candidate_no:1,winner_slot:1,kind:"played"}],preview:true};
  const sendBatch=(headers,body)=>fetch(ledgerURL+"/matches",{method:"POST",headers,body:JSON.stringify(body)});
  assert.ok([401,403].includes((await sendBatch({...adm,Origin:BASE},batchPayload)).status));
  assert.equal((await sendBatch({...historyHeaders,Origin:"https://outside.example"},batchPayload)).status,403);
  const batchPreview=await sendBatch(historyHeaders,batchPayload);
  assert.equal(batchPreview.status,200);
  const validated=await batchPreview.json();
  assert.equal(validated.add.length,1);
  const batchCommit={...batchPayload,preview:false,batch_token:validated.batch_token,source_confirmed:true};
  assert.equal((await sendBatch(historyHeaders,{...batchCommit,source_confirmed:false})).status,400);
  assert.equal((await sendBatch(historyHeaders,batchCommit)).status,201);
  assert.equal((await sendBatch(historyHeaders,batchCommit).then(r=>r.json())).added,0);
  assert.equal((await fetch(ledgerURL+"?"+new URLSearchParams({event:batchEvent}),{headers:adm})).headers.get("cache-control"),"no-store");
  const bulkEvent="大会内一括照合の権限検証";
  const bulkPlayers=await Promise.all(["合成 真紀","合成 由佳"].map(name=>fetch(BASE+"/api/players",{
    method:"POST",headers:adm,body:JSON.stringify({name,team:"合成所属"})
  }).then(r=>r.json())));
  assert.equal((await fetch(ledgerURL+"/roster",{method:"POST",headers:historyHeaders,body:JSON.stringify({
    event:bulkEvent,roster:bulkPlayers.map((p,i)=>({slot:i+1,name:p.name,team:p.team}))
  })})).status,201);
  const bulkPayload={event:bulkEvent,slot:1,bulk_identity:{index:0,number:bulkPlayers[0].player_no}};
  const sendBulk=(headers,data)=>fetch(ledgerURL+"/identity",{method:"POST",headers,body:JSON.stringify(data)});
  assert.ok([401,403].includes((await sendBulk({...adm,Origin:BASE},{...bulkPayload,preview:true})).status));
  assert.equal((await sendBulk({...historyHeaders,Origin:"https://outside.example"},{...bulkPayload,preview:true})).status,403);
  const bulkPreview=await sendBulk(historyHeaders,{...bulkPayload,preview:true});
  assert.equal(bulkPreview.status,200);
  assert.equal(bulkPreview.headers.get("cache-control"),"no-store");
  const bulkPlan=await bulkPreview.json();
  assert.equal(bulkPlan.slots,1);
  const bulkCommit={...bulkPayload,token:bulkPlan.token,attested:true};
  assert.equal((await sendBulk(historyHeaders,{...bulkCommit,attested:false})).status,400);
  assert.equal((await sendBulk(historyHeaders,bulkCommit)).status,200);
  assert.strictEqual((await fetch(BASE + "/api/app-mode", { method: "PUT", headers: adm, body: '{"mode":"full"}' })).status, 200, "運営担当者が大会運営に切り替えられる");
  assert.strictEqual((await fetch(BASE + "/api/app-mode", { method: "PUT", headers: own, body: '{"mode":"bad"}' })).status, 400);
  assert.strictEqual((await fetch(BASE + "/api/app-mode", { method: "PUT", headers: own, body: '{"mode":"full"}' })).status, 200);
  assert.strictEqual((await noFollow("/viewer")).status, 200, "大会運営モードでは閲覧画面に戻る");
  assert.strictEqual((await fetch(BASE + oldEndpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "旧経路 太郎", events: ["男子シングルス"] }) })).status, 404,
    "大会運営モードでも旧公開申込APIは受付しない");
  assert.strictEqual((await noFollow("/entry")).headers.get("location"), "/viewer");
  const pub = await fetch(BASE + "/api/public/tournaments");
  assert.strictEqual(pub.status, 200);
  assert.strictEqual((await fetch(BASE + `/api/tournaments/${c.id}/submissions`, { headers: adm }).then(r => r.json())).rows.length, 1, "申込は消えていない");
});

test("大会運営モード: 組合せの配置・自動生成・画面編集の入口は閉じ、JSON取り込みと進行・観戦の入口は残る", () => {
  const closed = [
    ["POST", "/api/tournaments/t1/bracket/generate"], ["POST", "/api/tournaments/t1/bracket/draw"], ["POST", "/api/tournaments/t1/bracket/sheet/ops"],
    ["POST", "/api/tournaments/t1/bracket/swap-partner"], ["POST", "/api/tournaments/t1/bracket/import-xlsx"], ["POST", "/api/tournaments/t1/league/generate"],
    ["POST", "/api/tournaments/t1/kumiawase/upload"], ["GET", "/api/tournaments/t1/seed-suggestions"], ["POST", "/api/tournaments/t1/entrants/upload-excel"],
    ["GET", "/api/templates/bracket-import.xlsx"],
  ];
  closed.forEach(([m, p]) => assert.strictEqual(M.isApiClosedInFullMode(m, p), true, m + " " + p));
  const open = [
    ["POST", "/api/tournaments/t1/bracket/import"], ["GET", "/api/tournaments/t1/bracket/export"], ["GET", "/api/tournaments/t1/bracket"],
    ["POST", "/api/matches/m1/finish"], ["GET", "/api/tournaments/t1/operations"], ["GET", "/api/public/tournaments/t1/matches"],
  ];
  open.forEach(([m, p]) => assert.strictEqual(M.isApiClosedInFullMode(m, p), false, m + " " + p));
});
