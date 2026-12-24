"use strict";
const {randomUUID} = require("node:crypto");
const {schoolName,teamKey} = require("./historical-affiliation");
const {eventTypes,eventKind} = require("./player-history-order");

const today = () => new Date(Date.now()+9*3600000).toISOString().slice(0,10);
const key = s => teamKey(String(s||"").normalize("NFKC")).replace(/俱/g,"倶").toLowerCase();
const level = s => /高校|高等学校|高専/.test(s) ? "high" : /中学/.test(s) ? "middle" :
  /小学/.test(s) ? "elementary" : /大学/.test(s) ? "university" : "";
const stages = ["","elementary","middle","high","university"];

// 原本の枠だけでは出場とはみなさない。完了した試合から本人と相方を別々にたどる。
function observations(db,day,due) {
  const eligible=new Map();
  const days=new Map(), slots=new Map();
  const scope=(tid,event,id)=>JSON.stringify([tid,event,id]);
  const events=new Map();
  for(const t of db.prepare(`SELECT id,name,date,event_config FROM tournaments
    WHERE coalesce(status,'')!='cancelled' AND id!='__manual_records__'
    AND substr(date,1,10)=date(substr(date,1,10),'+0 days') AND substr(date,1,10)<=?`).iterate(day)) {
    if(!/大会運営デモ|試演|テスト大会|デモ大会/.test(t.name)) events.set(t.id,{...t,types:eventTypes(t.event_config)});
  }
  function record(map,id,raw,t,event) {
    const value=String(raw||"").trim();
    if(!id || !key(value) || value.length>120 || /^(未所属|未登録|bye|要照合|不詳)$/i.test(value)) return;
    const team=schoolName(value,/中学|高校|小学|高体連|中体連/.test(event)?event:t.name)||value;
    if(!map.has(id)) map.set(id,new Map());
    map.get(id).set(key(team),team);
  }
  for(const s of db.prepare(`SELECT tournament_id,event,player_id,partner_player_id,partner_name,
    team,partner_team,verified_team,verified_partner_team FROM historical_review_slots WHERE disposition!='absent'`).iterate()){
    const t=events.get(s.tournament_id);
    if(!t) continue;
    if(s.player_id) record(slots,scope(t.id,s.event,s.player_id),s.verified_team||s.team,t,s.event);
    if(s.partner_player_id && s.partner_name) record(slots,scope(t.id,s.event,s.partner_player_id),s.verified_partner_team||s.partner_team,t,s.event);
  }
  const entrants=new Map(db.prepare(`SELECT id,tournament_id,event,player_id,partner_player_id,team,partner_team
    FROM entrants WHERE status='confirmed'`).all().map(e=>[e.id,e]));
  for(const m of db.prepare(`SELECT tournament_id,event,historical_event,round,winner_id,loser_id,
    winner_team,loser_team,player1_entrant_id,player2_entrant_id,historical_winner_partner_id,
    historical_loser_partner_id,result_source FROM matches WHERE status='completed'
    AND coalesce(review_state,'') IN ('','confirmed','resolved') AND NOT coalesce(is_walkover,0)
    AND winner_name!='BYE' AND loser_name!='BYE'`).iterate()){
    const t=events.get(m.tournament_id), event=m.historical_event||m.event;
    if(!t || /団体|チーム戦|リーグ|総当たり/.test(event+m.event+m.round) || t.types.get(m.event)==="team") continue;
    const date=t.date.slice(0,10);
    function add(id,team,historical=false){
      if(!id) return;
      if(!days.has(id)) days.set(id,new Map());
      const history=days.get(id);
      if(due && (due.has(id+"@"+t.id)||due.has("*@"+t.id))) {
        if(!eligible.has(id)) eligible.set(id,new Set());
        eligible.get(id).add(date);
      }
      const original=historical && (slots.get(scope(t.id,event,id))||slots.get(scope(t.id,m.event,id)));
      if(original) for(const name of original.values()) record(history,date,name,t,event);
      else record(history,date,team,t,event);
    }
    const historical=/^historical_/.test(m.result_source);
    const pair=["mixed","doubles"].includes(eventKind(event,t.types.get(m.event),[]));
    if(!historical) for(const eid of [m.player1_entrant_id,m.player2_entrant_id]){
      const e=entrants.get(eid);
      if(!e || e.tournament_id!==t.id || e.event!==m.event) continue;
      add(e.player_id,e.team);
      add(e.partner_player_id,e.partner_team);
    }
    for(const side of ["winner","loser"]){
      const id=m[side+"_id"], partner=m["historical_"+side+"_partner_id"];
      const parts=String(m[side+"_team"]||"").split(/\s*[／/]\s*/);
      if(!historical && [m.player1_entrant_id,m.player2_entrant_id].some(eid=>id && entrants.get(eid)?.player_id===id)) continue;
      const split=parts.length===2 && partner && id && id!==partner;
      add(id,split||(!pair&&!partner&&parts.length===1)?parts[0]:"",historical);
      add(partner,split?parts[1]:"",historical);
    }
  }
  return {days,eligible};
}

// 試合開催日と所属履歴を比較して更新の可否を決める。同日に複数の所属が出る場合や進学前に戻る場合は保留する。
function decide(p,rows,history){
  if(!history?.size) return "noResult";
  const dates=[...history.keys()].sort().reverse(), latest=dates[0];
  if(history.get(latest).size!==1) return "conflict";
  const [[next,team]]=history.get(latest), current=key(p.team);
  if(next===current) return "same";
  const open=rows.filter(a=>!a.end_date);
  if(open.length>1 || (open.length && key(open[0].team)!==current)) return "multiple";
  const boundary=rows.flatMap(a=>[a.start_date,a.end_date]).filter(Boolean).sort().pop()||"";
  if(latest<=boundary) return "older";
  // 起算日不明の既存所属には、本人がその所属で出場した日付が必要。
  if(p.team && !open[0]?.start_date && !dates.some(d=>d<latest && history.get(d).has(current))) return "undated";
  const from=level(schoolName(p.team)||p.team), kind=level(team);
  if(from && kind && stages.indexOf(kind)<stages.indexOf(from)) return "regression";
  let date=latest;
  for(const d of dates.slice(1)){
    if(d<=boundary || history.get(d).size!==1 || !history.get(d).has(next)) break;
    date=d;
  }
  return {id:p.id,old:p.team,prior:open[0]?.id,team,kind,date,latest,
    type:!p.team?"empty":from&&kind&&from!==kind?"school":"change"};
}

function scan(db,day=today(),due=null){
  const {days:seen,eligible}=observations(db,day,due), changes=[], counts={}, rows=new Map();
  for(const a of db.prepare("SELECT id,player_id,team,start_date,end_date FROM affiliations").iterate()){
    if(!rows.has(a.player_id)) rows.set(a.player_id,[]);
    rows.get(a.player_id).push(a);
  }
  for(const p of db.prepare("SELECT id,team FROM players WHERE merged_into IS NULL").iterate()){
    if(due && !eligible.has(p.id)) continue;
    const r=decide(p,rows.get(p.id)||[],seen.get(p.id));
    const reason=typeof r==="string"?r:r.type;
    counts[reason]=(counts[reason]||0)+1;
    if(typeof r!=="string" && (!due || eligible.get(p.id).has(r.latest))) changes.push(r);
  }
  return {counts,changes};
}

// 変更された試合と出場枠のIDだけを再評価する。登録と同じ取引内で予約し、再起動にも耐える。
// 戦績・原本枠などの変更から、所属を見直す必要のある選手を処理待ちに入れる。
function install(db){
  db.exec(`CREATE TABLE IF NOT EXISTS result_team_queue(
    pid TEXT NOT NULL, tid TEXT NOT NULL, PRIMARY KEY(pid,tid)) WITHOUT ROWID`);
  for(const [table,fields,columns,when] of [
    ["matches",["winner_id","loser_id","historical_winner_partner_id","historical_loser_partner_id"],
      "status,review_state,is_walkover,winner_team,loser_team,player1_entrant_id,player2_entrant_id,event,historical_event","NEW.status='completed'"],
    ["historical_review_slots",["player_id","partner_player_id"],"team,partner_team,verified_team,verified_partner_team,disposition","1"],
    ["entrants",["player_id","partner_player_id"],"team,partner_team,status","1"]
  ]){
    const enqueue=fields.map(f=>`INSERT INTO result_team_queue SELECT NEW.${f},NEW.tournament_id
      WHERE NEW.${f} IS NOT NULL AND NEW.${f}<>'' ON CONFLICT DO NOTHING;`).join("\n");
    const partners=table==="matches" ? ["player_id","partner_player_id"].map(f=>`
      INSERT INTO result_team_queue SELECT ${f},tournament_id FROM entrants
      WHERE id IN (NEW.player1_entrant_id,NEW.player2_entrant_id) AND ${f} IS NOT NULL AND ${f}<>''
      ON CONFLICT DO NOTHING;`).join("") : "";
    for(const op of ["INSERT","UPDATE"]) db.exec(`CREATE TRIGGER IF NOT EXISTS result_team_${table}_${op}
      AFTER ${op==="INSERT"?op:"UPDATE OF "+fields.join(",")+","+columns} ON ${table}
      WHEN NEW.tournament_id IS NOT NULL AND ${when} BEGIN ${enqueue} ${partners} END`);
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS result_team_date AFTER UPDATE OF date,status ON tournaments
    WHEN NEW.date IS NOT OLD.date OR (OLD.status='cancelled' AND NEW.status!='cancelled')
    BEGIN INSERT INTO result_team_queue VALUES ('*',NEW.id) ON CONFLICT DO NOTHING; END`);
}

function apply(db,changes){
  const close=db.prepare("UPDATE affiliations SET end_date=? WHERE id=? AND player_id=? AND coalesce(end_date,'')=''");
  const add=db.prepare("INSERT INTO affiliations(id,player_id,team,kind,start_date,end_date,note) VALUES(?,?,?,?,?,?,?)");
  const update=db.prepare("UPDATE players SET team=?,updated_at=datetime('now','localtime') WHERE id=? AND team IS ? AND merged_into IS NULL");
  for(const c of changes){
    if(c.prior){
      if(close.run(c.date,c.prior,c.id).changes!==1) throw Error("旧所属が変更されています");
    }else if(c.old) add.run(randomUUID(),c.id,c.old,level(c.old),"",c.date,"大会結果反映前の所属");
    add.run(randomUUID(),c.id,c.team,c.kind,c.date,"","大会結果から自動反映");
    if(update.run(c.team,c.id,c.old).changes!==1) throw Error("選手情報が変更されています");
  }
}

// WALの同一スナップショット内で再確認。途中で他端末が更新した場合は全体を取り消して次回再試行。
// 候補の判定と所属履歴の更新を同じ処理単位で行う。変更する場合は前所属の期間を閉じて次の所属を追加する。
function sync(db,day=today(),all=false){
  return db.transaction(()=>{
    const due=db.prepare(`SELECT q.pid,q.tid,substr(t.date,1,10) AS day FROM result_team_queue q
      LEFT JOIN tournaments t ON t.id=q.tid WHERE coalesce(substr(t.date,1,10),'')<=?`).all(day);
    if(!all&&!due.length) return {};
    const targets=new Set(due.map(r=>r.pid+"@"+r.tid));
    const {changes:batch,counts}=scan(db,day,all?null:targets);
    apply(db,batch);
    const done=db.prepare("DELETE FROM result_team_queue WHERE pid=? AND tid=?");
    for(const r of due) done.run(r.pid,r.tid);
    return {counts,updated:batch.length};
  })();
}
function start(db){
  const {Worker}=require("node:worker_threads");
  install(db);
  const pending=db.prepare(`SELECT 1 FROM result_team_queue q LEFT JOIN tournaments t ON t.id=q.tid
    WHERE coalesce(substr(t.date,1,10),'')<=? LIMIT 1`);
  let busy=false;
  setInterval(()=>{
    if(busy || !pending.get(today())) return;
    const worker=new Worker(__filename,{workerData:db.name});
    busy=true;
    worker.on("error",()=>console.error("[所属] 更新を次回に再試行します"));
    worker.on("exit",()=>{busy=false;});
  },15000).unref();
}
module.exports={scan,decide,install,sync,start};
if(!require("node:worker_threads").isMainThread && require.main===module){
  const db=new (require("better-sqlite3"))(require("node:worker_threads").workerData,{fileMustExist:true});
  try {sync(db);} finally {db.close();}
}
