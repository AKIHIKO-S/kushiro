// チームDBの集計。当時の出場所属による実績と、所属履歴から選んだメンバーの戦力を切り替えられるようにする。
"use strict";

const { groupKey, fiscalYear } = require("./entry-statistics");
const { schoolName, teamKey } = require("./historical-affiliation");
const { historicalRoundView } = require("./historical-rounds");
const { eventKind, eventTypes, compareEventGroups } = require("./player-history-order");
const { recordNames } = require("./player-record-names");
const { recordNameForPeriod } = require("../public/shared/player-match-records");
const { promote } = require("../public/shared/kushiro");

const today = () => new Date(Date.now()+9*3600000).toISOString().slice(0,10);
const distinct = a => [...new Set(a.filter(Boolean))];
const keyOf = ids => JSON.stringify([...ids].sort());
const collate = new Intl.Collator("ja",{numeric:true});
const kinds=["mixed","doubles","singles","other"];
const rate = (w,l) => w+l ? Math.round(1000*w/(w+l))/10 : null;
function group(rows, key) {
  const map = new Map();
  for (const r of rows) {
    const k = key(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}
function summary(rows) {
  const played = rows.filter(g => !g.excluded);
  const wins = played.filter(g => g.won).length, losses = played.length-wins;
  const scored = played.filter(g => Number.isInteger(g.low) && g.high>g.low && g.low>=0);
  const awards = new Set(), titles = new Set();
  for (const g of rows) {
    if (g.round!=="決勝" && g.round!=="準決勝") continue;
    const key = JSON.stringify([g.tid,g.event,g.side.key || g.side.name]);
    awards.add(key);
    if (g.round==="決勝" && g.won) titles.add(key);
  }
  return { wins, losses, rate:rate(wins,losses), games:played.length, count:rows.length,
    tournaments:distinct(rows.map(r=>r.tid)).length, people:distinct(rows.flatMap(r=>r.ids)).length,
    titles:titles.size, top4:awards.size, scored:scored.length,
    close:scored.filter(g=>g.high-g.low===1).length, straight:scored.filter(g=>g.won && !g.low).length,
    seeded:played.filter(g=>g.opp.seed>0 && g.opp.seed<=8).length,
    seededWins:played.filter(g=>g.opp.seed>0 && g.opp.seed<=8 && g.won).length };
}
function breakdown(rows, key) {
  return [...group(rows,key)].map(([label,list])=>({label,...summary(list),date:list[0].date}));
}

// 同じ試合の同じ側を2人分加算しない。現メンバー同士の対戦も勝率から外す。
function selectGames(matches, team, members) {
  const out = [];
  for (const m of matches) {
    const selected = s => members ? s.ids.filter(id=>members.has(id)) : s.teams.length>1 ?
      s.ids.filter((id,i)=>s.byId ? s.byId[id]===team : s.teams[i]===team) : s.teams.includes(team) ? s.ids : [];
    const present = s => members ? s.ids.some(id=>members.has(id)) : s.teams.includes(team);
    const won = present(m.w), lost = present(m.l);
    if (!won && !lost) continue;
    const side = won ? m.w : m.l, opp = won ? m.l : m.w;
    const internal = won && lost;
    const excluded = m.walk ? "不戦" : internal ? "内部対戦" :
      !members && (side.teams.length>1 || opp.teams.length>1) ? "合同ペア" :
      !members && !opp.teams.length ? "相手所属不明" : "";
    const {w,l,...game} = m;
    out.push({...game,side,opp,won,internal,excluded,ids:distinct([...selected(side),...(internal?selected(opp):[])])});
  }
  return out;
}

// 試合と出場記録を走査してチーム・選手の対応をまとめる。画面を切り替えるたびに全試合を読み直さずに済むようにする。
async function buildIndex(sql, db) {
  // 大会進行中の通信を長く止めないよう、読み取り専用の接続で分割する。
  const pause = () => new Promise(done=>setImmediate(done));
  const day = today(), teams = new Map(), labels = new Map(), nameCache = new Map();
  // 正規化された所属から同じキーを再現。類似名、末尾のA・Bはまとめない。
  function teamId(raw) {
    if (nameCache.has(raw)) return nameCache.get(raw);
    const name = schoolName(raw) || String(raw||"").trim();
    const key = db.normalizeTeam(name);
    if (!teamKey(raw) || !key || /^(?:個人|なし|無所属|不明|未所属|未登録|bye|[-ー―]+)$/.test(key)) return "";
    const id = groupKey(key);
    if (!teams.has(id)) teams.set(id,{id,name,members:new Set(),aliases:new Set()});
    const t=teams.get(id);
    t.aliases.add(String(raw).trim());
    nameCache.set(raw,id);
    return id;
  }
  const players = new Map(sql.prepare("SELECT id,name,team,merged_into FROM players").all().map(p=>[p.id,p]));
  function resolve(id) {
    const p=players.get(id);
    return p?.merged_into ? db.resolvePlayerId(id) : p?.id || "";
  }
  const names = recordNames(sql, resolve);
  const history = group(sql.prepare("SELECT player_id,team,start_date,end_date FROM affiliations").all(),a=>resolve(a.player_id));
  const at = (id,d) => distinct((history.get(id)||[]).filter(a=>(!a.start_date || a.start_date<=d) &&
    (!a.end_date || a.end_date>d)).map(a=>teamId(a.team)));
  for (const p of players.values()) {
    if (p.merged_into) continue;
    const current = at(p.id,day);
    // 旧台帳で所属履歴の行がない選手だけ、マスターの所属を補う。
    if (!history.has(p.id) && teamId(p.team)) current.push(teamId(p.team));
    for (const id of current) {
      teams.get(id).members.add(p.id);
      const name = String(p.team||"").trim();
      if (name && teamId(name)===id) labels.set(name,(labels.get(name)||0)+1);
    }
    p.current=current;
  }
  for (const [name] of [...labels].sort((a,b)=>a[1]-b[1])) teams.get(teamId(name)).name=schoolName(name)||name;
  const transfers=[];
  for (const [pid,list] of history) for (const a of list) {
    const team=teamId(a.team);
    if (team && pid) transfers.push({team,pid,name:players.get(pid)?.name,start:a.start_date,end:a.end_date});
  }
  // 紙の略称と確認済みの所属が異なる場合、同大会・同種目・同一IDで一意の訂正だけを採用する。
  const verified=new Map();
  if (sql.prepare("PRAGMA table_info(historical_review_slots)").all().some(c=>c.name==="verified_team")) {
    for(const row of sql.prepare(`SELECT tournament_id,event,player_id,partner_player_id,verified_team,verified_partner_team
      FROM historical_review_slots WHERE disposition!='absent' AND (verified_team!='' OR verified_partner_team!='')`).iterate()) {
      for(const [id,name] of [[row.player_id,row.verified_team],[row.partner_player_id,row.verified_partner_team]]) {
        if(!id || !name) continue;
        const k=JSON.stringify([row.tournament_id,row.event,resolve(id)]);
        verified.set(k,verified.has(k)&&verified.get(k)!==name?null:name);
      }
    }
  }
  const entrants = new Map(sql.prepare(`SELECT id,player_id,partner_player_id,team,partner_team,
    partner_name,seed FROM entrants`).all().map(e=>[e.id,e]));
  const tournaments = new Map(sql.prepare("SELECT id,name,date,event_config FROM tournaments WHERE COALESCE(status,'')!='cancelled'").all()
    .map(t=>[t.id,{...t,types:eventTypes(t.event_config)}]));
  const statement = sql.prepare(`SELECT tournament_id,event,round,round_order,result_source,match_no,historical_event,historical_round,historical_round_order,
    winner_id,loser_id,winner_name,loser_name,winner_team,loser_team,winner_sets,loser_sets,
    historical_winner_partner_id,historical_loser_partner_id,historical_winner_partner_name,
    historical_loser_partner_name,winner_entrant_id,player1_entrant_id,player2_entrant_id,is_walkover
    FROM matches WHERE status='completed' AND tournament_id!='__manual_records__'
    AND COALESCE(review_state,'') NOT IN ('pending','recheck','void')
    AND COALESCE(is_walkover,0) IN (0,1) AND winner_name NOT IN ('','BYE') AND loser_name NOT IN ('','BYE')`);
  const rows=[];
  for (const row of statement.iterate()) {
    rows.push(row);
    if (rows.length%400===0) await pause();
  }
  const matches=[];
  let scanned=0;
  for (let m of rows) {
    if (++scanned%200===0) await pause();
    const t=tournaments.get(m.tournament_id);
    if (!t || /大会運営デモ/.test(t.name) || /団体|チーム戦/.test(m.event) || t.types.get(m.event)==="team") continue;
    if (/^historical_/.test(m.result_source)) {
      t.rounds ||= historicalRoundView(sql,t.id);
      m=t.rounds.match(m);
    }
    const a=entrants.get(m.player1_entrant_id), b=entrants.get(m.player2_entrant_id);
    const first=m.winner_entrant_id ? a?.id===m.winner_entrant_id : m.winner_id && a?.player_id===m.winner_id;
    const second=m.winner_entrant_id ? b?.id===m.winner_entrant_id : m.winner_id && b?.player_id===m.winner_id;
    const kind=eventKind(m.event,t.types.get(m.event),[]);
    function side(k,e) {
      const pid=resolve(m[k+"_id"] || e?.player_id);
      const partner=resolve(m["historical_"+k+"_partner_id"] || e?.partner_player_id);
      const ids=distinct([pid,partner]);
      const other=m["historical_"+k+"_partner_name"] || e?.partner_name;
      const pair=!!(partner || other || kind==="mixed" || kind==="doubles");
      let name=m[k+"_name"];
      if (other && !name.includes(other)) name+="・"+other;
      const nameParts=names.size ? name.split(/\s*[・/／]\s*/u) : [];
      const firstName=names.at(pid,t.date,nameParts[0]);
      const secondName=names.at(partner,t.date,other || nameParts[1]);
      const formerNames={};
      if (firstName?.former) formerNames[pid]=firstName.name;
      if (secondName?.former) formerNames[partner]=secondName.name;
      if (firstName || secondName) {
        name=[firstName?.name || nameParts[0],secondName?.name || other || nameParts[1]].filter(Boolean).join("・");
      }
      const raw=m[k+"_team"] || e?.team || "";
      const parts=raw.split(/\s*[\/／]\s*/u);
      const official=id=>verified.get(JSON.stringify([t.id,m.source_event||m.event,id]));
      const left=official(pid),right=official(partner);
      const clubs=(left||right ? [left||parts[0],pair&&(right||parts[1]||parts[0])].filter(Boolean) : parts).map(teamId);
      if (pair && e?.partner_team && !/^historical_/.test(m.result_source)) clubs.push(teamId(e.partner_team));
      if (!clubs.some(Boolean) && t.date && ids.length===(pair?2:1)) {
        const atDate=ids.map(id=>at(id,t.date));
        if (atDate.every(list=>list.length===1)) clubs.push(...atDate.flat());
      }
      const byId={};
      if(pid) byId[pid]=clubs[0];
      if(partner) byId[partner]=clubs[1] || clubs[0];
      const affiliations=distinct(clubs);
      return {name,ids,formerNames,byId,teams:affiliations,club:affiliations.map(id=>teams.get(id).name).join(" / "),
        pair,seed:e?.seed||0,key:ids.length===(pair?2:1)?keyOf(ids):""};
    }
    const w=side("winner",first?a:second?b:null),l=side("loser",first?b:second?a:null);
    matches.push({tid:t.id,date:t.date||"",year:fiscalYear(t.date),label:t.name,event:m.event,kind,
      round:m.round,order:m.round_order,no:m.match_no,high:m.winner_sets,low:m.loser_sets,walk:!!m.is_walkover,w,l});
  }
  matches.sort((a,b)=>b.date.localeCompare(a.date)||collate.compare(a.label,b.label)||a.tid.localeCompare(b.tid)
    ||kinds.indexOf(a.kind)-kinds.indexOf(b.kind)||collate.compare(a.event,b.event)||a.order-b.order||a.no-b.no);
  const applications=[], lookup=new Map();
  for (const t of db.getEntryStatisticsTournaments()) {
    if (!tournaments.has(t.id) || t.level==="hokkaido" || /大会運営デモ/.test(t.name)) continue;
    await pause();
    const source=db.getEntryStatisticsSource(t.id,{includeDetails:false,resolvedPlayers:lookup});
    for (const e of source.entries) if (e.status==="confirmed" && e.has_submission_team) {
      const team=teamId(e.group_name);
      if (team) applications.push({team,year:fiscalYear(t.date),tid:t.id,name:t.name,people:e.people.map(p=>p.player_id),
        fee:e.saved_fee??e.estimated_fee,estimated:e.saved_fee==null && e.estimated_fee!=null});
    }
  }
  const leagueNames=new Map();
  for(const row of sql.prepare("SELECT payload FROM kushiro_plans").iterate()) {
    let state;
    try {state=JSON.parse(row.payload);} catch {continue;}
    for(const squad of state?.roster||state?.preview||[]) {
      if(squad.name) leagueNames.set(squad.name,teamId(squad.name));
      if(squad.organization) leagueNames.set(squad.organization,teamId(squad.organization));
    }
  }
  // 過去の所属人数は選手IDで一度だけ数える。編成用のメンバー集合には加えない。
  const ever=new Map([...teams].map(([id,t])=>[id,new Set(t.members)]));
  for(const a of transfers) if(!a.start || a.start<=day) ever.get(a.team).add(a.pid);
  for(const m of matches) if(m.date && m.date<=day) {
    for(const side of [m.w,m.l]) for(const id of side.ids) ever.get(side.byId[id])?.add(id);
  }
  for(const [id,ids] of ever) teams.get(id).historySize=ids.size;
  return {teams,players,transfers,matches,applications,day,leagueNames,resolve};
}

// 表示するチーム、年度、所属の見方に合わせて集計対象を選ぶ。勝敗と組み合わせの明細を同じ対象から作る。
function detail(index,team,query) {
  const {matches,players,transfers,applications}=index;
  const current=query.mode==="current", year=Number(query.year)||0;
  const tokens=new Map([...team.members].map(id=>[groupKey(team.id+id),id]));
  const chosen=distinct(String(query.roster||"").split(","));
  const ids=chosen.map(token=>tokens.get(token));
  if (ids.length>6 || ids.some(id=>!team.members.has(id)) || (ids.length && !current)) return {error:"編成対象の選手から6名まで選んでください"};
  const members=ids.length?new Set(ids):team.members;
  const all=selectGames(matches,team.id,current?members:null);
  const games=all.filter(g=>!year||g.year===year);
  const active=games.filter(g=>!g.excluded);
  const people=distinct([...team.members,...all.flatMap(g=>g.ids)]);
  const perPerson=group(games.flatMap(g=>g.ids.map(id=>({id,g}))),r=>r.id);
  const roster=people.map(id=>{
    const p=players.get(id);
    const list=(perPerson.get(id)||[]).map(r=>r.g);
    const name = current ? p?.name : recordNameForPeriod(p?.name,list.map(g=>g.side.formerNames?.[id] || g.opp.formerNames?.[id]));
    return {id,token:groupKey(team.id+id),name:name||"未照合",current:team.members.has(id),selected:members.has(id),
      now:(p?.current||[]).map(id=>index.teams.get(id).name).join(" / "),...summary(list)};
  }).sort((a,b)=>Number(b.current)-Number(a.current)||b.wins-a.wins||a.name.localeCompare(b.name,"ja"));
  const opponents=breakdown(active,g=>g.opp.club||"所属不明").sort((a,b)=>b.games-a.games);
  const since=(parseInt(index.day)-3)+index.day.slice(4);
  const recent=breakdown(all.filter(g=>!g.excluded && g.date>=since && g.date<=index.day),g=>g.opp.club||"所属不明")
    .sort((a,b)=>a.games-b.games || a.date.localeCompare(b.date));
  const pairs=[...group(active.filter(g=>g.side.pair&&g.side.key),g=>g.side.key)]
    .map(([key,list])=>({key,label:distinct(list.map(g=>g.side.name)).join("／"),...summary(list)})).sort((a,b)=>b.games-a.games);
  const fees=applications.filter(a=>a.team===team.id);
  const entries=[...group(fees,a=>a.year)].map(([year,list])=>({year,entries:list.length,
    players:distinct(list.flatMap(a=>a.people)).length,missing:list.flatMap(a=>a.people).filter(id=>!id).length,
    yen:list.reduce((n,a)=>n+(a.fee||0),0),estimated:list.filter(a=>a.estimated).length,unknown:list.filter(a=>a.fee==null).length
  })).sort((a,b)=>b.year-a.year);
  const annual=breakdown(all,g=>g.year).sort((a,b)=>b.label-a.label);
  for (const row of annual) {
    const previous=all.filter(g=>g.year===row.label-1);
    if (!row.label || !previous.length) continue;
    const before=new Set(previous.flatMap(g=>g.ids));
    const now=new Set(all.filter(g=>g.year===row.label).flatMap(g=>g.ids));
    row.retained=[...now].filter(id=>before.has(id)).length;
    row.newFaces=now.size-row.retained;
    row.absent=before.size-row.retained;
  }
  const tournaments=[...group(games,g=>g.tid)].map(([tid,list])=>({tid,label:list[0].label,date:list[0].date,...summary(list)}));
  const events=breakdown(games,g=>g.event).sort((a,b)=>compareEventGroups(
    {date:"",label:"",event:a.label,kind:eventKind(a.label,null,[])},
    {date:"",label:"",event:b.label,kind:eventKind(b.label,null,[])}));
  return {id:team.id,name:team.name,mode:current?"現メンバーの戦力":"当時の所属実績",year,
    summary:summary(games),annual,tournaments,events,opponents,recent,since,pairs,roster,entries,
    transfers:transfers.filter(a=>a.team===team.id).sort((a,b)=>String(b.start).localeCompare(String(a.start))),
    games,selected:ids,day:index.day};
}

// 登録名と前回名を保ったまま、くしろリーグの各出場チームに対して集計する。
function league(sql,db,index,team) {
  const rows=[];
  for (const t of sql.prepare("SELECT t.id FROM tournaments t JOIN kushiro_plans p ON p.tournament_id=t.id ORDER BY t.date DESC").all()) {
    const data=db.kushiro.read(t.id);
    let season;
    for(const squad of data.teams) {
      const ids=distinct(squad.members.map(p=>index.resolve(p.id)));
      if (index.leagueNames.get(squad.name)!==team.id && index.leagueNames.get(squad.organization)!==team.id &&
          ![squad.name,squad.organization].some(name=>db.normalizeTeam(name)===db.normalizeTeam(team.name)) &&
          !ids.some(id=>team.members.has(id))) continue;
      const last=Math.max(1,...data.previous.map(p=>p.division||0),Math.ceil(data.teams.length/5));
      const old=data.previous.filter(p=>db.normalizeTeam(p.name)===db.normalizeTeam(squad.previous||squad.name));
      const prior=old.length===1 && old[0].rank>0 && data.teams.filter(p=>db.normalizeTeam(p.previous||p.name)===db.normalizeTeam(squad.previous||squad.name)).length===1?old[0]:null;
      const priorIds=distinct((prior?.members||[]).map(p=>index.resolve(p.id)));
      season ||= require("./kushiro-strength").singles(index,data.date).matches;
      const strength=list=>summary(selectGames(season,null,new Set(list)));
      rows.push({tid:t.id,token:groupKey(squad.id),title:data.title,name:squad.name,division:squad.division,rank:squad.rank,
        preview:data.preview,previous:prior?.division,priorRank:prior?.rank,proposal:prior?promote(prior.division,prior.rank,last):0,
        linked:ids.length,size:squad.members.length,retained:prior?ids.filter(id=>priorIds.includes(id)).length:null,
        before:strength(priorIds),after:strength(ids)});
    }
  }
  return rows;
}

// 既存のシード・BYE配置を利用。最初の案を含む候補を比較し、同所属を優先、次に再戦数を最小化。
// くしろリーグ編成の根拠を作る。前回順位と今の選手構成を使い、各チームの配置案を比べる。
async function draft(sql,db,index,query) {
  const t=sql.prepare("SELECT id,name,date,event_config FROM tournaments WHERE id=?").get(String(query.tid||""));
  const event=String(query.event||"");
  if (!t?.date || eventTypes(t.event_config).get(event)==="team" || /団体|チーム戦/.test(event)) return {error:"日付のある個人戦を選んでください"};
  const entries=sql.prepare(`SELECT id,name,team,partner_name,partner_team,is_doubles,player_id,partner_player_id,seed,entry_round
    FROM entrants WHERE tournament_id=? AND event=? AND COALESCE(status,'confirmed')='confirmed' AND name!='BYE' ORDER BY id`).all(t.id,event);
  if (entries.length<2 || entries.length>512) return {error:"確定した2〜512枠の種目を選んでください"};
  const since=(parseInt(t.date)-3)+t.date.slice(4);
  const records=new Map(),counts=new Map();
  for (const m of index.matches) {
    if (m.walk || m.date<since || m.date>=t.date || m.tid===t.id || !m.w.key || !m.l.key) continue;
    for (const s of [m.w,m.l]) {
      if (!records.has(s.key)) records.set(s.key,{wins:0,losses:0,rivals:[]});
      records.get(s.key).rivals.push(s===m.w?m.l.key:m.w.key);
      records.get(s.key)[s===m.w?"wins":"losses"]++;
    }
    const k=keyOf([m.w.key,m.l.key]);
    counts.set(k,(counts.get(k)||0)+1);
  }
  const candidates=entries.map(e=>{
    const ids=distinct([index.resolve(e.player_id),index.resolve(e.partner_player_id)]);
    e.key=ids.length===(e.is_doubles||e.partner_name?2:1)?keyOf(ids):"";
    e.label=[e.name,e.partner_name].filter(Boolean).join("・");
    const {wins,losses,rivals}=records.get(e.key)||{wins:0,losses:0,rivals:[]};
    const opposition=rivals.length ? rivals.reduce((sum,id)=>{
      const r=records.get(id);
      return sum+(r.wins+2)/(r.wins+r.losses+4);
    },0)/rivals.length : null;
    return {name:e.label,team:distinct([e.team,e.partner_team]).join(" / "),wins,losses,seed:e.seed,
      linked:!!e.key,opposition,score:wins+losses?0.8*(wins+2)/(wins+losses+4)+0.2*opposition:null};
  }).sort((a,b)=>(b.score??-1)-(a.score??-1)||b.wins-a.wins);
  const byId=new Map(entries.map(e=>[e.id,e]));
  let best,baseline,blockSizes;
  for(let n=0;n<16;n++) {
    await new Promise(done=>setImmediate(done));
    const preview=()=>db.drawSingleBracket(t.id,event,{preview:true,teamLedger:true,draw_seed:n,block_sizes:blockSizes});
    let r=preview();
    if (r.needs_block_sizes) {blockSizes=r.suggested; r=preview();}
    if (r.error) return {error:r.error};
    const occupied=r.leaves.filter(Boolean);
    if (occupied.length!==entries.length || new Set(occupied.map(e=>e.id)).size!==entries.length || occupied.some(e=>{
      const src=byId.get(e.id);
      return !src || ["name","partner_name","team","partner_team","player_id","partner_player_id","entry_round"].some(k=>e[k]!==src[k]) ||
        (src.seed && src.seed!==e.seed);
    })) return {error:"名簿が変わりました。更新してください。"};
    const size=r.leaves.length;
    const pairs=[];
    let repeats=0,unknown=0;
    for(let i=0;i<size;i+=2) {
      const a=byId.get(r.leaves[i]?.id),b=byId.get(r.leaves[i+1]?.id);
      const meetings=a?.key && b?.key ? counts.get(keyOf([a.key,b.key]))||0 : null;
      if(a && b && meetings===null) unknown++;
      repeats+=meetings||0;
      pairs.push({left:a?.label||"BYE",right:b?.label||"BYE",meetings});
    }
    const score=[r.r1_same_club,unknown,repeats];
    if(!best || score.some((v,i)=>v<best.score[i] && score.slice(0,i).every((x,j)=>x===best.score[j]))) {
      best={score,pairs,warnings:r.warnings,seed:n,blocks:r.blockSizes};
    }
    baseline ||= score;
  }
  return {...best,baseline,candidates,event,title:t.name,since,until:t.date};
}

function create(sql,db) {
  let snapshot,loading,expires=0;
  async function refresh() {
    const reader=sql.memory ? sql : new (require("better-sqlite3"))(sql.name,{readonly:true});
    try {
      if (reader!==sql) reader.exec("BEGIN");
      snapshot=await buildIndex(reader,db);
      expires=Date.now()+30000;
    } finally {
      if (reader!==sql) reader.close();
    }
  }
  return async function read(query={}) {
    if (loading || !snapshot || Date.now()>=expires || query.refresh==="1") {
      loading ||= refresh().finally(()=>{loading=null;});
      await loading;
    }
    const idx=snapshot;
    if (query.view==="formation") {
      const tid=String(query.tid||"");
      if (!sql.prepare("SELECT 1 FROM tournaments WHERE id=?").get(tid)) return {error:"大会を確認してください"};
      const data=db.kushiro.read(tid);
      return require("./kushiro-strength").formation(idx,data);
    }
    if (query.view==="draw") return draft(sql,db,idx,query);
    if (!query.team) {
      const teams=[...idx.teams.values()].map(t=>({id:t.id,name:t.name,aliases:[...t.aliases],size:t.historySize}))
        .sort((a,b)=>b.size-a.size || a.name.localeCompare(b.name,"ja"));
      const events=sql.prepare(`SELECT t.id,t.name,t.date,e.event FROM tournaments t JOIN entrants e ON e.tournament_id=t.id
        WHERE t.date!='' AND COALESCE(e.status,'confirmed')='confirmed' AND e.name!='BYE' AND e.event!=''
        AND e.event NOT LIKE '%団体%' GROUP BY t.id,e.event HAVING COUNT(*)>=2 ORDER BY t.date DESC,e.event`).all();
      return {teams,events,years:distinct(idx.matches.map(m=>m.year)).sort((a,b)=>b-a)};
    }
    const team=idx.teams.get(query.team);
    if (!team) return {error:"所属が見つかりません"};
    if (query.view==="league") return {league:league(sql,db,idx,team)};
    if (query.year && !/^\d{4}$/.test(query.year)) return {error:"年度を確認してください"};
    return detail(idx,team,query);
  };
}
module.exports={create,summary,selectGames,detail,draft};
