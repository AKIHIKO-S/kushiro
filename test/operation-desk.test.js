"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "spectator";
const db = require("../db");
const seed = require("../tools/seed-operation-demo");
const conflicts = require("../lib/operation-conflicts");

test("独立したデモを一度だけ取り込み、3種目の掛け持ちと台の競合を防ぐ", () => {
  const id = seed(db);
  assert.equal(seed(db), id);
  assert.equal(db.getTournaments().length, 1);
  const st = db.getOperationState(id, true);
  assert.deepEqual([st.player_progress.length, st.total_matches, st.tables.length, st.on_table.length, st.waiting],
    [64,83,24,18,39]);
  assert.equal(st.player_progress.filter(p => Object.keys(p.events).length === 3).length, 8);
  const pair = st.on_table.find(m => m.player1_partner_id);
  assert.ok(db.getPlayerSurvivalByEvent(pair.player1_partner_id, id)[pair.event].has_active_match);
  const blocked = st.callable.filter(m => m.is_blocked);
  assert.equal(blocked.length, 22);
  const active = blocked.find(m => m.blocks.some(b => b.type === "playing"));
  assert.ok(db.callMatch(active.id, 3, null, { force: true }).error);
  const [a,b] = st.callable.filter(m => !m.is_blocked);
  assert.equal(a.op_token, db.operationToken(db.getMatch(a.id)));
  assert.ok(!db.callMatch(a.id, 3, null, { auto_assign_referee: false }).error);
  assert.notEqual(a.op_token, db.operationToken(db.getMatch(a.id)));
  assert.equal(b.op_token, db.operationToken(db.getMatch(b.id)));
  assert.ok(db.callMatch(b.id, 3, null, {auto_assign_referee:false}).error);
  const pub = db.getOperationState(id);
  assert.equal(pub.on_table.length, 19);
  assert.ok(!pub.player_progress && pub.on_table.every(m => !m.op_token));
});

test("相方が別所属や同じ優先度の別種目でも重ねて呼べない。同姓の別IDは呼べる", () => {
  const entrants = new Map([["e",{name:"架空 甲",team:"北",player_id:"a",partner_name:"試験 乙",partner_team:"南",partner_player_id:"b"}]]);
  const first = {id:"first",player1_entrant_id:"e",status:"on_table",event:"男女複",table_no:8};
  const active = conflicts([first], entrants, () => 1, () => [], true);
  const second = {id:"second",event:"女子複",player1_name:"試験 乙",player1_team:"西",player1_id:"b"};
  assert.equal(active.blocks(second,false)[0].locked_by_table,8);
  assert.equal(active.blocks({...second,id:"other",player1_team:"南",player1_id:"c"}).length,0);
  const prior = conflicts([{...first, status:"pending"}], entrants, e=>e==="男女複"?1:2, () => [], true);
  assert.equal(prior.blocks(second)[0].type,"priority");
  assert.equal(prior.blocks(second,false).length,0);
});

test("途中登場を含む左右の枠番号を再取込しても変えない。重複位置は取込前に止まる", () => {
  const make = () => db.createTournament({name:"練習大会",date:"2099-01-01"});
  const event="男子シングルス", t=make();
  const data = {format:"tabletennis-bracket-v1",event,auto_create_players:false,matches:[
    {bracket_round:1,bracket_pos:1,player1_name:"試演 乙",player2_name:"試演 丙",player1_bracket_number:92,player2_bracket_number:93},
    {bracket_round:2,bracket_pos:0,player1_name:"試演 甲",player1_bracket_number:91,round:"スーパーシード戦"},
    {bracket_round:3,bracket_pos:0,player2_name:"試演 丁",player2_bracket_number:94,round:"決勝"},
  ]};
  assert.ok(db.importBracket(t.id,data).success);
  const exp = db.exportBracket(t.id,event);
  assert.equal(exp.bracket_size,8);
  const next=make();
  assert.ok(db.importBracket(next.id,{...exp,auto_create_players:false}).success);
  const numbers=id=>db.getEntrants(id,event).map(e=>[e.bracket_number,e.bracket_side]).sort();
  assert.deepEqual(numbers(next.id),[[91,"L"],[92,"L"],[93,"L"],[94,"R"]]);
  assert.match(db.importBracket(t.id,{...data,matches:[...data.matches,data.matches[0]]}).error,/重複/);
  assert.deepEqual(numbers(t.id),numbers(next.id));
});

test("観戦の4方向で全24台の座標が重複せず、回転しても台番号に対応する", () => {
  const TT = {};
  vm.runInNewContext(fs.readFileSync(require.resolve("../public/shared/court-board.js"),"utf8"),{TT});
  for (let r=0;r<4;r++) {
    const seen = new Set();
    for (let y=1;y<=4;y++) for (let x=1;x<=6;x++) {
      const [u,v]=TT.courtBoard.rotate(x,y,6,4,r);
      assert.ok(u>=1 && v>=1 && u<=(r%2?4:6) && v<=(r%2?6:4));
      seen.add(u+"-"+v);
    }
    assert.equal(seen.size,24);
  }
});

test("観戦と運営で種目の区分を合わせ、台の幅に応じて単複を読み分けられる", () => {
  const TT = {};
  const KTTAEventGender = require("../public/shared/event-gender");
  vm.runInNewContext(fs.readFileSync(require.resolve("../public/shared/court-board.js"), "utf8"), { TT, KTTAEventGender });
  for (const [name, tone, label, code] of [
    ["女子ダブルスAブロック", "cb-female cb-double", "女子複", "女複"],
    ["混合ダブルス", "cb-mixed cb-double", "混合複", "混複"],
    ["男女混合ダブルス", "cb-mixed cb-double", "混合複", "混複"],
    ["ミックスダブルス", "cb-mixed cb-double", "混合複", "混複"],
    ["一般男子シングルス", "cb-male", "男子単", "男単"],
    ["女子シングルス（1〜4回戦）", "cb-female", "女子単", "女単"],
    ["男子複", "cb-male cb-double", "男子複", "男複"],
    ["ＷＤ", "cb-female cb-double", "女子複", "女複"],
    ["Women's Doubles", "cb-female cb-double", "女子複", "女複"],
    ["女子団体", "cb-female", "女子団", "女団"],
    ["団体戦", "cb-neutral", "団体戦", "団体"],
  ]) {
    const e = TT.courtBoard.eventInfo(name);
    assert.deepEqual([e.tone, e.label, e.code], [tone, label, code], name);
  }
});
