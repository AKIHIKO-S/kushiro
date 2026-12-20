"use strict";
// 受付DBと隔離された観戦トライアルに限り、架空の選手で1大会を取り込む。
function seed(db) {
  const name = "大会運営デモ（架空の対戦）";
  if (process.env.KTTA_APP_MODE !== "spectator" ||
      ![":memory:", "/var/lib/ktta-spectator-trial/tournament.db"].includes(process.env.DB_PATH)) {
    throw new Error("観戦トライアル専用です");
  }
  const existing = db.getTournaments().find(t => t.name === name);
  const events = ["混合ダブルス","男子ダブルス","女子ダブルス","男子シングルス","女子シングルス"];
  const doubles = events.slice(0,3);
  let previous = [];
  if (existing) {
    if (db.kvGet("operation_demo_tid") !== existing.id) throw new Error("同じ名前の大会があります。内容を確認してください。");
    if (db.kvGet("operation_demo_100") === existing.id) return existing.id;
    // 初期版の試演専用。試合の進行や用紙の発行があれば、その状態を優先して中止する。
    const st = db.getOperationState(existing.id,true);
    const ledger = db.matchPapers.list(existing.id);
    if (existing.status!=="ongoing" || st.total_matches!==83 || st.player_progress.length!==64 ||
        st.on_table.length!==18 || ledger.length!==5 || ledger.some(c=>!events.includes(c.event) ||
          c.finished || c.revision || !c.ready || c.rows.some(m=>m.serial || m.queued)) ||
        st.on_table.some(m=>m.pending || m.referee_id || m.referee_name || m.extra_tables))
      throw new Error("試演大会が初期状態から変更されています。上書きしません");
    previous = st.on_table.filter(m=>doubles.includes(m.event));
    for (const m of previous) db.uncallMatch(m.id);
  }
  const t = existing || db.createTournament({ name, date:new Intl.DateTimeFormat("sv-SE",{ timeZone:"Asia/Tokyo" }).format(new Date()),
    venue:"練習アリーナ", status:"preparation", court_count:24, court_rows:4, court_cols:6, numbering_origin:"bottom-right",
    public_view_enabled:false, enforce_referee_rule:true });
  if (!existing) db.updateEntrySettings(t.id, { entries_open:false, event_config:events.map((name,i) => ({
    name, type:i===0 ? "mixed" : i<3 ? "doubles" : "singles" })) });
  const first = ["青空","若葉","月見","七色","白波","星見","朝霧","緑丘"];
  const known = existing ? db.getPlayers() : [];
  const people = Array.from({length:100},(_,i) => {
    const name="試演" + first[i%8] + " " + ["甲","乙","丙","丁","戊","己","庚","辛","壬","癸","子","丑","寅"][Math.floor(i/8)];
    const team="架空" + first[i%8] + "クラブ";
    const old=known.filter(p=>p.name===name && p.team===team);
    if (old.length!==(existing && i<64 ? 1 : 0)) throw new Error("試演用名簿が一致しません");
    return old[0] || db.createPlayer({ name,team,gender:i<32 || (i>=64 && i<82)?"male":"female" });
  });
  for (const [index,event] of events.entries()) {
    if (existing && index>=3) continue;
    // 旧名簿の先頭8組を維持。追加分は男女各18人で、混合と男女別の掛け持ちも設ける。
    const count = index<3 ? 16 : 32;
    const seats = Array.from({length:count},(_,n) => {
      const start=index===2 || index===4 ? 32 : 0;
      const offset=index===2 ? 82 : 64;
      const pos=index>=3 ? start+n : index===0 ? (n<8?n:64+n-8)
        : n<8 ? start+4+2*n : offset+2+2*(n-8);
      const a=people[pos], b=index>=3 ? null : people[index===0 ? (n<8?32+n:82+n-8) : pos+1];
      return { name:b ? a.name+" / "+b.name : a.name, team:b ? a.team+" / "+b.team : a.team };
    });
    const matches = [];
    for (let size=count,r=1; size>1; r++,size/=2) {
      for (let pos=0; pos<size/2; pos++) {
        const m = { bracket_pos:pos, bracket_round:r, round:size===2?"決勝":size===4?"準決勝":size===8?"準々決勝":r+"回戦" };
        if (r===1) for (const s of [1,2]) {
          const no=pos*2+s, x=seats[no-1];
          m["player"+s+"_name"]=x.name;
          m["player"+s+"_team"]=x.team;
          m["player"+s+"_bracket_number"]=no;
        }
        matches.push(m);
      }
    }
    // デモの照合表は試合配列を参照せず、架空名簿から決勝側を起点に組み立てる。
    const rows=[];
    for (let n=1,r=Math.log2(count);n<count;n*=2,r--) {
      for(let k=1;k<=n;k++) rows.push({
        code:r+"-"+k,round:["決勝","準決勝","準々決勝"][Math.log2(n)] || r+"回戦",
        inputs:[2*k-1,2*k].map(no=>r===1?{no,...seats[no-1]}:(r-1)+"-"+no+"勝者"),
        next:n===1?"決勝終了":(r+1)+"-"+Math.ceil(k/2)+"枠"+(k%2?1:2)
      });
    }
    const data={format:"tabletennis-bracket-v1",event,matches,bracket_size:count,auto_create_players:false,
      verify_draw:true,paper_draw:{event,rows}};
    const result = db.importBracket(t.id,{...data,import_revision:db.planBracketImport(t.id,data).import_revision});
    if (result.error) throw new Error(result.error);
  }
  db.migrateBracketSheets(t.id);
  const originals=db.matchPapers.list(t.id);
  if (originals.length!==5) throw new Error("種目が不足しています");
  for (const c of originals) {
    if (!c.ready || c.entries!==(doubles.includes(c.event)?16:32)) throw new Error("原本の枠数または進出先が一致しません");
    const r=db.matchPapers.approve(t.id,c);
    if (r.error) throw new Error(r.error);
  }
  if (!existing) {
    const started=db.updateTournament(t.id,{status:"ongoing"});
    if (started.error) throw new Error(started.error);
  }
  const courts = [12,4,8,16,2,9,15,19,5,7,11,13,17,21,23,1,14,20];
  const calls = db.getOperationState(t.id).callable.filter(m=>!m.is_blocked);
  const initial = calls.filter(m=>!doubles.includes(m.event) || m.bracket_pos<4);
  const plan = existing ? previous.map(old=>({
    table:old.table_no, match:calls.find(m=>m.event===old.event && m.player1_name===old.player1_name && m.player2_name===old.player2_name)
  })) : courts.map((table,i)=>({ table,match:initial[i] }));
  for (const {table,match} of plan) {
    if (!match) throw new Error("呼出できる対戦が足りません");
    const r = db.callMatch(match.id, table, null, { auto_assign_referee:false });
    if (r.error) throw new Error(r.error);
  }
  const summary = db.getOperationState(t.id,true);
  if (summary.total_matches!==107 || summary.on_table.length!==18 || summary.player_progress.length !== 100 || !summary.callable.some(m=>m.is_blocked) ||
      !summary.callable.some(m=>!m.is_blocked)) throw new Error("対戦と掛け持ちの照合に失敗しました");
  db.updateTournament(t.id, { public_view_enabled:true });
  db.kvSet("operation_demo_tid",t.id);
  db.kvSet("operation_demo_100",t.id);
  return t.id;
}
module.exports = seed;
if (require.main === module) {
  if (process.env.KTTA_APP_MODE !== "spectator" || process.env.DB_PATH !== "/var/lib/ktta-spectator-trial/tournament.db")
    throw new Error("観戦トライアル専用です");
  const db = require("../db");
  if (!db.kvGet("spectator_trial_tournament")) throw new Error("専用DBの確認が必要です");
  process.stdout.write(db.seedOperationDemo()+"\n");
}
