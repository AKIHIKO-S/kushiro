"use strict";
// 受付DBと隔離された観戦トライアルに限り、架空の選手で1大会を取り込む。
function seed(db) {
  const name = "大会運営デモ（架空の対戦）";
  if (process.env.KTTA_APP_MODE !== "spectator" ||
      ![":memory:", "/var/lib/ktta-spectator-trial/tournament.db"].includes(process.env.DB_PATH)) {
    throw new Error("観戦トライアル専用です");
  }
  const existing = db.getTournaments().find(t => t.name === name);
  if (existing) {
    if (db.kvGet("operation_demo_tid") !== existing.id) throw new Error("同じ名前の大会があります。内容を確認してください。");
    return existing.id;
  }
  const t = db.createTournament({ name, date:new Intl.DateTimeFormat("sv-SE",{ timeZone:"Asia/Tokyo" }).format(new Date()),
    venue:"練習アリーナ", status:"preparation", court_count:24, court_rows:4, court_cols:6, numbering_origin:"bottom-right",
    public_view_enabled:false, enforce_referee_rule:true });
  const events = ["混合ダブルス","男子ダブルス","女子ダブルス","男子シングルス","女子シングルス"];
  db.updateEntrySettings(t.id, { entries_open:false, event_config:events.map((name,i) => ({
    name, type:i===0 ? "mixed" : i<3 ? "doubles" : "singles" })) });
  const first = ["青空","若葉","月見","七色","白波","星見","朝霧","緑丘"];
  const people = Array.from({length:64},(_,i) => db.createPlayer({
    name:"試演" + first[i%8] + " " + ["甲","乙","丙","丁","戊","己","庚","辛"][Math.floor(i/8)],
    team:"架空" + first[i%8] + "クラブ", gender:i<32?"male":"female" }));
  for (const [index,event] of events.entries()) {
    // 参加者の一部は3種目に出場し、単独種目の対戦は同時進行できる。
    const count = [8,8,8,32,32][index];
    const seats = Array.from({length:count},(_,n) => {
      const a = people[index===0?n: (index===2 || index===4 ? 32 : 0) + (index<3 ? n*2+4 : n)];
      const b = index===0 ? people[n+32] : index<3 ? people[people.indexOf(a)+1] : null;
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
    const result = db.importBracket(t.id, { format:"tabletennis-bracket-v1", event, matches, bracket_size:count, auto_create_players:false });
    if (result.error) throw new Error(result.error);
  }
  db.updateTournament(t.id, { status:"ongoing" });
  const courts = [12,4,8,16,2,9,15,19,5,7,11,13,17,21,23,1,14,20];
  const calls = db.getOperationState(t.id).callable.filter(m=>!m.is_blocked);
  for (let i=0; i<courts.length; i++) {
    const m = calls[i];
    if (!m) throw new Error("呼出できる対戦が足りません");
    const r = db.callMatch(m.id, courts[i], null, { auto_assign_referee:false });
    if (r.error) throw new Error(r.error);
  }
  const summary = db.getOperationState(t.id,true);
  if (summary.player_progress.length !== 64 || !summary.callable.some(m=>m.is_blocked) ||
      !summary.callable.some(m=>!m.is_blocked)) throw new Error("対戦と掛け持ちの照合に失敗しました");
  db.updateTournament(t.id, { public_view_enabled:true });
  db.kvSet("operation_demo_tid",t.id);
  return t.id;
}
module.exports = seed;
if (require.main === module) {
  if (process.env.KTTA_APP_MODE !== "spectator" || process.env.DB_PATH !== "/var/lib/ktta-spectator-trial/tournament.db")
    throw new Error("観戦トライアル専用です");
  const db = require("../db");
  if (!db.kvGet("spectator_trial_tournament")) throw new Error("専用DBの確認が必要です");
  process.stdout.write(seed(db)+"\n");
}
