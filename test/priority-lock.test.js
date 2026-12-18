// 種目優先順位ロック(このシステムの中核)の回帰テスト。
//   団体 > 混合ダブルス > ダブルス > シングルス。上位種目で生存中(未敗退で将来試合あり)の選手は、
//   下位種目では呼べない(上位の決着待ち)。force で強制呼出は可能。
//   通しリハーサルで動作確認した挙動を固定する(callMatch / getPriorityLockForPlayer)。
// 実行: node --test test/priority-lock.test.js
process.env.DB_PATH = "/tmp/ktta_priolock_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");
after(() => { for (const x of ["", "-wal", "-shm"]) try { fs.rmSync(process.env.DB_PATH + x, { force: true }); } catch (e) {} });

// 指定種目・選手で pending の対戦カードを1つ作る(player_id/氏名/status を設定)。
function mkMatch(tid, event, round, pA, pB) {
  const m = db.createMatch({ tournament_id: tid, event, round });
  db.editMatch(m.id, {
    event, round, status: "pending",
    player1_id: pA.id, player1_name: pA.name, player2_id: pB.id, player2_name: pB.name,
  });
  return db.getMatch(m.id);
}

test("上位種目(混合D)で生存中の選手は下位種目(男子S)で呼べない・force で可・審判の待機解除後は可", () => {
  const t = db.createTournament({ name: "priolock", date: "2027-07-07" });
  const p1 = db.createPlayer({ name: "甲 一郎", team: "A" });
  const p2 = db.createPlayer({ name: "乙 二郎", team: "B" });
  const p3 = db.createPlayer({ name: "丙 三郎", team: "C" });
  db.updateTournament(t.id, { status: "ongoing" });   // 呼出は ongoing のみ可(#9)

  const mixed = mkMatch(t.id, "混合ダブルス", "1回戦", p1, p2);  // 上位種目(priority 2)
  const singles = mkMatch(t.id, "男子シングルス", "1回戦", p1, p3); // 下位種目(priority 10), p1 共有

  // 1) p1 が混合Dで生存中 → 男子Sの呼出はロック
  let r = db.callMatch(singles.id, 1);
  assert.ok(r && r.error && /上位種目/.test(r.error), "上位種目ロックで拒否: " + JSON.stringify(r).slice(0, 120));
  assert.ok((r.blocked || []).some(b => b.type === "priority"), "priority ブロックが含まれる");

  // 2) force=true なら強制呼出できる
  const rf = db.callMatch(singles.id, 1, null, { force: true });
  assert.ok(rf && !rf.error, "force で呼出成功: " + JSON.stringify(rf).slice(0, 120));
  db.uncallMatch(singles.id);  // 後続テストのため戻す

  // 混合の敗者は台を閉じて審判待機を解除したあとで男子シングルスに呼べる。
  db.callMatch(mixed.id, 2);
  db.finishMatchOp(mixed.id, { winner_slot: 2, sets: [[11, 5], [11, 5]] });   // p2 勝ち, p1 敗退
  const standby=db.getOperationState(t.id,true).referee_standby[0];
  assert.equal(standby.table,2);
  assert.equal(standby.candidates[0].id,p1.id);
  const refused=db.callMatch(singles.id,1,null,{force:true});
  assert.equal(refused.can_force,false);
  assert.equal(refused.blocked[0].type,"referee");
  assert.ok(db.updateStandby(mixed.id,0,"古い表示").error);
  assert.ok(db.updateStandby(mixed.id,0,standby.key).ok);
  const r3 = db.callMatch(singles.id, 1);
  assert.ok(r3 && !r3.error, "上位種目決着後は男子Sを呼べる: " + JSON.stringify(r3).slice(0, 120));
});

test("同位/下位種目は呼出をロックしない(ダブルス生存中でも混合Dは呼べる)", () => {
  const t = db.createTournament({ name: "priolock2", date: "2027-07-08" });
  const p1 = db.createPlayer({ name: "戊 五郎", team: "E" });
  const p2 = db.createPlayer({ name: "己 六郎", team: "F" });
  const p3 = db.createPlayer({ name: "庚 七郎", team: "G" });
  db.updateTournament(t.id, { status: "ongoing" });

  mkMatch(t.id, "一般男子ダブルス", "1回戦", p1, p2);            // priority 3(下位)
  const mixed = mkMatch(t.id, "混合ダブルス", "1回戦", p1, p3);   // priority 2(上位)
  // p1 がダブルス(下位)で生存中でも、上位の混合Dは呼べる(下位はロックしない)
  const r = db.callMatch(mixed.id, 1);
  assert.ok(r && !r.error, "下位種目生存は上位種目の呼出をロックしない: " + JSON.stringify(r).slice(0, 120));
});

test("同じ台の敗者は次戦の終了まで別種目に呼べず、別台・強制割当・審判解除でも取り違えない",()=>{
  const t=db.createTournament({name:"審判検証",status:"ongoing",court_count:6});
  db.updateTournament(t.id,{status:"ongoing"});
  const [a,b,c,d,e,f,g,h,i]=Array.from("ABCDEFGHI",n=>db.createPlayer({name:"試演 "+n,team:"試験"}));
  const match=(x,y)=>mkMatch(t.id,"男子シングルス","1回戦",x,y);
  const first=match(a,b), second=match(c,d), next=match(b,e), other=match(f,g), last=match(h,i);
  const end=m=>db.finishMatchOp(m.id,{winner_slot:1,winner_sets:3,loser_sets:0});
  const desk=()=>db.getOperationState(t.id,true);
  assert.ok(!db.callMatch(first.id,1).error);
  assert.ok(!end(first).error);
  const duty=desk().referee_standby[0];
  assert.ok(!db.callMatch(other.id,2).referee_name);
  assert.equal(db.callMatch(second.id,1,null,{expected_duty:duty.key}).referee_id,b.id);
  assert.ok(db.updateStandby(duty.source,0,duty.key).error);
  assert.equal(desk().referee_standby.length,0);
  assert.ok(desk().callable.find(m=>m.id===next.id).blocks.some(x=>x.type==="referee"));
  assert.ok(db.callMatch(next.id,3,null,{force:true}).error);
  assert.ok(db.assignAnyReferee(other.id,b.id,{force:true}).error);
  assert.ok(db.assignAnyReferee(other.id,null,{referee_name:"試演Ｂ"}).error);
  assert.ok(db.assignReferee(other.id,c.id).error);
  assert.ok(db.editMatch(next.id,{status:"on_table",table_no:3}).error);
  assert.ok(db.assignAnyReferee(second.id,null).error);
  assert.ok(db.setRefereeRequired(second.id,false).error);
  assert.ok(!end(second).error);
  assert.ok(!db.callMatch(next.id,3).error);
  assert.ok(db.callMatch(last.id,1,null,{expected_duty:duty.key}).error);
  assert.equal(db.callMatch(last.id,1).referee_id,d.id);
  db.uncallMatch(last.id);
  assert.equal(desk().referee_standby[0].candidates[0].id,d.id);
});

test("棄権者を次の審判にしない。名前だけの審判は空白・全半角をそろえて判定する",()=>{
  const t=db.createTournament({name:"試演棄権",court_count:4});
  db.updateTournament(t.id,{status:"ongoing"});
  const [a,b,c,d]=Array.from("甲乙丙丁",n=>db.createPlayer({name:"試演 "+n,team:"試験"}));
  const first=mkMatch(t.id,"女子シングルス","1回戦",a,b);
  const other=mkMatch(t.id,"女子シングルス","1回戦",c,d);
  assert.ok(!db.callMatch(first.id,1).error);
  assert.ok(!db.finishMatchOp(first.id,{winner_slot:1,walkover:true}).error);
  assert.equal(db.getOperationState(t.id,true).referee_standby.length,0);
  assert.ok(!db.callMatch(other.id,1).referee_name);
  const next=mkMatch(t.id,"女子シングルス","2回戦",a,b);
  assert.ok(!db.assignAnyReferee(other.id,null,{referee_name:"試演　甲"}).error);
  assert.ok(db.callMatch(next.id,2,null,{force:true}).error);
});

for (const event of ["混合ダブルス","男子ダブルス","女子ダブルス"]) {
  test(event+"の敗者2人は待機・担当・呼出取消後も別々の対戦に出られず、次戦の確定で解放される",()=>{
    const t=db.createTournament({name:"ペア審判検証",court_count:5});
    db.updateTournament(t.id,{status:"ongoing"});
    const players=Array.from("12345678",n=>db.createPlayer({name:"試演ペア "+n,team:"架空"}));
    for (const i of [0,2]) {
      const a=players[i], b=players[i+1];
      db.createEntrant({tournament_id:t.id,event,name:a.name,player_id:a.id,is_doubles:true,
        partner_name:b.name,partner_player_id:b.id,team:a.team,partner_team:b.team});
    }
    assert.ok(!db.generateBracket(t.id,event,{}).error);
    const desk=()=>db.getOperationState(t.id,true);
    const first=desk().callable.find(m=>m.event===event);
    const ids=[first.player1_id,first.player1_partner_id];
    assert.ok(ids[0] && ids[1] && ids[0]!==ids[1]);
    const singles=ids.map((id,i)=>mkMatch(t.id,(i?"女子":"男子")+"シングルス","1回戦",
      players.find(p=>p.id===id),players[4+i]));
    const game=mkMatch(t.id,"男子シングルス","1回戦",players[6],players[7]);
    const checkBlocked=waiting=>{
      assert.equal(desk().player_progress.filter(p=>p.referee).length,2);
      for (const [i,id] of ids.entries()) {
        assert.equal(db.getPlayerRefereeLock(id,t.id).waiting,waiting);
        assert.equal(desk().callable.find(m=>m.id===singles[i].id).blocks[0].type,"referee");
        const r=db.callMatch(singles[i].id,i+2,null,{force:true});
        assert.ok(r.error && !r.can_force);
      }
    };
    assert.ok(!db.callMatch(first.id,1).error);
    assert.ok(!db.finishMatchOp(first.id,{winner_slot:2,winner_sets:3,loser_sets:1}).error);
    const d=desk().referee_standby[0];
    assert.deepEqual(d.candidates.map(p=>p.id),ids);
    assert.ok(db.updateStandby(first.id,1,d.key).error);
    db.setOperationSettings(t.id,{enforce_referee_rule:false});
    checkBlocked(true);
    db.setOperationSettings(t.id,{enforce_referee_rule:true});
    assert.ok(db.callMatch(game.id,1,null,{auto_assign_referee:false}).error);
    assert.ok(db.callMatch(game.id,1,players[4].id).error);
    checkBlocked(true);
    const assigned=db.callMatch(game.id,1,null,{expected_duty:d.key});
    assert.deepEqual([assigned.referee_id,assigned.referee_partner_id],ids);
    assert.ok(db.assignAnyReferee(game.id,players[4].id).error);
    assert.ok(db.updateStandby(first.id,0,d.key).error);
    assert.ok(db.editMatch(game.id,{referee_id:players[4].id}).error);
    assert.ok(db.editMatch(game.id,{player2_id:ids[1]}).error);
    checkBlocked(false);
    db.uncallMatch(game.id);
    assert.ok(!db.getMatch(game.id).referee_partner_id);
    checkBlocked(true);
    assert.ok(!db.callMatch(game.id,1).error);
    assert.ok(!db.finishMatchOp(game.id,{winner_slot:1,winner_sets:3,loser_sets:2}).error);
    for (const [i,id] of ids.entries()) {
      assert.equal(db.getPlayerRefereeLock(id,t.id),null);
      assert.ok(!db.callMatch(singles[i].id,i+2).error);
    }
  });
}
