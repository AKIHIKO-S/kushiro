// 個人のゲーム数・勝敗の集計を検証する。相方、スコア未記載、不戦勝を目的の違う指標に混ぜない。
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const {create}=require("../lib/public-players");
const w={addEventListener(){}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../public/shared/common.js"),"utf8"),
  {window:w,console,setTimeout(){},setInterval(){}});

test("ダブルスの相方とゲーム数なしの勝利は数えるが、完封・ゲーム率には混ぜない",()=>{
  const a={id:"a",matches:[
    {winner_id:"b",winner_partner_id:"a",loser_id:"c",loser_partner_id:"d",winner_sets:0,loser_sets:0,round:"Aブロック決勝"},
    {winner_id:"c",loser_id:"a",winner_sets:3,loser_sets:1},
    {winner_id:"a",loser_id:"d",winner_sets:3,loser_sets:0,is_walkover:1},
  ]};
  const stats=w.TT.computePlayerStats(a);
  assert.equal(stats.wins,1);assert.equal(stats.losses,1);
  assert.equal(stats.scored,1);assert.equal(stats.setRate,25);
  assert.equal(stats.shutout.w,0);assert.equal(stats.shutout.winRate,null);
  assert.equal(stats.scoreDist.win.length,0);assert.equal(stats.rounds.champion,0);
});

test("2番枠が勝った場合、公開する各ゲームの得点とマッチの得点を同じ選手側にそろえる",()=>{
  const a={id:"a",name:"架空一"},b={id:"b",name:"架空二"};
  const m={tournament_id:"fixture",tournament_date:"2026-09-01",status:"completed",winner_id:b.id,loser_id:a.id,player1_id:a.id,player2_id:b.id,
    winner_sets:3,loser_sets:0,sets:[[5,11],[8,11],[9,11]]};
  const api=create({getDirectoryPlayers:()=>[a,b],getPlayer:id=>({...([a,b].find(p=>p.id===id)),matches:[m]}),
    getDirectoryTournaments:()=>[{id:"fixture",public_view_enabled:1}],kvGet:()=>"fixture-only"});
  const row=p=>api.playerPage(api.pidOf(p.id)).tournaments[0].rows[0];
  assert.deepEqual(row(b).sets,["11-5","11-8","11-9"]);assert.equal(row(b).score,"3-0");
  assert.deepEqual(row(a).sets,["5-11","8-11","9-11"]);assert.equal(row(a).score,"0-3");
});
