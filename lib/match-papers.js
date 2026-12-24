// 原本との対戦照合と対戦票。大会・種目ごとの照合結果から、呼出、QR発行、選手報告、結果確定を検査する。
"use strict";
const {createHash,randomBytes}=require("node:crypto");
const paperDraw=require("./paper-draw");
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const failure=error=>({error});
const expired=()=>failure("失効した対戦票です。訂正・再発行後の最新の用紙を確認してください。");
const key=(round,pos)=>round+"/"+pos;
const sides=[1,2];
const matchSlot=(m,s)=>{
  const k="player"+s+"_";
  return [m[k+"entrant_id"]||"",m[k+"id"]||"",m[k+"name"]||"",m[k+"team"]||""];
};
const bye=x=>x[2]==="BYE";
const empty=x=>x.every(v=>!v);
const same=(a,b)=>a.every((x,i)=>x===b[i]);
const byeSlot=["","","BYE",""];
const eligible=m=>m.bracket_round>0 && !/リーグ|総当たり/.test(m.round) && !/団体/.test(m.event);
const badRoute="進出先が原本の回戦・位置と一致しません";
const norm=v=>String(v||"").normalize("NFKC").replace(/[\s\/・]+/g,"");
function result(m) {
  if (m.status!=="completed") return null;
  if (m.is_walkover && ((!m.winner_name && !m.loser_name) || m.winner_name==="BYE")) return byeSlot;
  const found=sides.map(s=>matchSlot(m,s)).filter(x=>x[2] && !bye(x) && x[2]===m.winner_name &&
    (!m.winner_entrant_id || m.winner_entrant_id===x[0]) && (!m.winner_id || m.winner_id===x[1]));
  return found.length===1 ? found[0] : null;
}
module.exports=function createMatchPapers(sql,{getMatch,getTournament,operationToken,setBracketLock,parseTie,canonicalStructHash,setPendingResult,getPendingResult}) {
  // 原本には初期枠と進出先の指紋だけを固定し、試合中に変わる結果と分ける。
  sql.exec(`
    CREATE INDEX IF NOT EXISTS match_parent_ids ON matches(next_match_id);
    CREATE TABLE IF NOT EXISTS draw_references(
      tid TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      event TEXT NOT NULL, hashes TEXT, PRIMARY KEY(tid,event)
    );
    CREATE TABLE IF NOT EXISTS match_originals(
      tid TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      event TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, manifest TEXT NOT NULL,
      checked_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(tid,event)
    );
    CREATE TABLE IF NOT EXISTS match_papers(
      mid TEXT PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
      tid TEXT NOT NULL, event TEXT NOT NULL, code TEXT UNIQUE, revision INTEGER NOT NULL,
      serial INTEGER NOT NULL DEFAULT 0, signature TEXT, court INTEGER, issued_at TEXT, queued INTEGER
    );
    CREATE INDEX IF NOT EXISTS paper_jobs ON match_papers(tid,queued);
    CREATE TABLE IF NOT EXISTS paper_checks(
      mid TEXT PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE, serial INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paper_rules(
      tid TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE, event TEXT NOT NULL,
      round TEXT NOT NULL, required INTEGER NOT NULL CHECK(required IN (2,3)), PRIMARY KEY(tid,event,round)
    );
    CREATE TABLE IF NOT EXISTS paper_formats(
      mid TEXT PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE, required INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS release_paper_format AFTER UPDATE ON matches
      WHEN OLD.status='on_table' AND NEW.status NOT IN ('on_table','completed')
        OR NEW.player1_entrant_id IS NOT OLD.player1_entrant_id OR NEW.player2_entrant_id IS NOT OLD.player2_entrant_id
      BEGIN DELETE FROM paper_formats WHERE mid=OLD.id; END;
    CREATE TABLE IF NOT EXISTS match_printers(
      tid TEXT PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE, device TEXT, expires INTEGER
    );
    CREATE TRIGGER IF NOT EXISTS revoke_match_paper AFTER UPDATE ON matches
      WHEN OLD.status='completed' AND NEW.status!='completed'
        OR OLD.status='on_table' AND (NEW.status!='on_table' OR NEW.table_no IS NOT OLD.table_no)
        OR NEW.status='completed' OR NEW.event IS NOT OLD.event
        OR NEW.player1_entrant_id IS NOT OLD.player1_entrant_id OR NEW.player2_entrant_id IS NOT OLD.player2_entrant_id
        OR NEW.player1_id IS NOT OLD.player1_id OR NEW.player2_id IS NOT OLD.player2_id
        OR NEW.player1_name IS NOT OLD.player1_name OR NEW.player2_name IS NOT OLD.player2_name
        OR NEW.player1_team IS NOT OLD.player1_team OR NEW.player2_team IS NOT OLD.player2_team
      BEGIN UPDATE match_papers SET code=NULL,queued=NULL WHERE mid=OLD.id; END;
  `);
  const original=sql.prepare("SELECT * FROM match_originals WHERE tid=? AND event=?");
  const referenceFor=sql.prepare("SELECT hashes FROM draw_references WHERE tid=? AND event=?");
  function saveReference(tid,event,hashes) {
    sql.prepare("INSERT OR REPLACE INTO draw_references(tid,event,hashes) VALUES(?,?,?)")
      .run(tid,event,JSON.stringify(hashes));
  }
  const paper=sql.prepare("SELECT * FROM match_papers WHERE mid=?");
  const formats=sql.prepare("SELECT event,round,required FROM paper_rules WHERE tid=? ORDER BY event,round");
  const locked=sql.prepare("SELECT required FROM paper_formats WHERE mid=?");
  const freeze=sql.prepare("INSERT OR IGNORE INTO paper_formats(mid,required) VALUES(?,?)");
  const rules=tid=>{
    const rows=formats.all(tid);
    return {rows,version:hash([tid,rows])};
  };
  function inherited(rows,m) {
    const at=(event,round)=>rows.find(x=>x.event===event && x.round===round)?.required;
    return at(m.event,m.round) || at(m.event,"") || at("","") || 0;
  }
  const requiredFor=m=>locked.get(m.id)?.required ?? inherited(formats.all(m.tournament_id),m);
  const setRule=sql.transaction((tid,{event,round,required,version})=>{
    const t=getTournament(tid);
    if (!t || !["ongoing","preparation","scheduled"].includes(t.status) ||
        typeof event!=="string" || typeof round!=="string" || (round && !event) ||
        ![0,2,3].includes(required)) return failure("大会・種目・回戦とゲーム制を確認してください");
    if (rules(tid).version!==version) return failure("別の端末でゲーム制が変わりました。設定を開き直してください");
    if (event && !games.all(tid,event).some(m=>eligible(m) && (!round || m.round===round)))
      return failure("指定した種目・回戦が見つかりません");
    // 更新前の旧版が発行した票・報告には、後から先取数を強制しない。
    sql.prepare(`INSERT OR IGNORE INTO paper_formats(mid,required)
      SELECT m.id,0 FROM matches m LEFT JOIN match_papers p ON m.id=p.mid
      WHERE m.tournament_id=? AND (m.status='completed' OR p.code IS NOT NULL OR COALESCE(m.pending_result,'')<>'')`).run(tid);
    if (required) sql.prepare("INSERT OR REPLACE INTO paper_rules VALUES(?,?,?,?)").run(tid,event,round,required);
    else sql.prepare("DELETE FROM paper_rules WHERE tid=? AND event=? AND round=?").run(tid,event,round);
    return rules(tid);
  }).immediate;
  function checkOutput(tid,{id,serial,token}) {
    if (typeof id!=="string" || !Number.isSafeInteger(serial)) return expired();
    const m=getMatch(id);
    if (!m || m.tournament_id!==tid || operationToken(m)!==token) return expired();
    const row=sql.prepare(`INSERT OR REPLACE INTO paper_checks(mid,serial) SELECT mid,serial FROM match_papers
      WHERE mid=? AND tid=? AND code IS NOT NULL AND serial=?`).run(id,tid,serial);
    return row.changes ? {ok:true} : expired();
  }
  const members=sql.prepare(`SELECT e.id,e.name,e.team,e.partner_name,e.partner_team,e.is_doubles,
    e.bracket_number,e.bracket_side,e.entry_round,e.player_id,e.partner_player_id,p.id AS known,q.id AS partner_known
    FROM entrants e LEFT JOIN players p ON p.id=e.player_id LEFT JOIN players q ON q.id=e.partner_player_id
    WHERE e.tournament_id=? AND e.event=?`);
  const games=sql.prepare(`SELECT m.*,f.required AS frozen FROM matches m
    LEFT JOIN paper_formats f ON f.mid=m.id WHERE m.tournament_id=? AND m.event=? AND m.bracket_round>0
    ORDER BY m.bracket_round,m.bracket_pos,m.id`);
  const parent=sql.prepare("SELECT * FROM matches WHERE next_match_id=?");
  const source=sql.prepare(`SELECT rev_no,tree_hash,sheet_hash,source FROM bracket_sheets
    WHERE tournament_id=? AND event=? AND status='confirmed' ORDER BY rev_no DESC LIMIT 1`);
  // 取込台帳と現在のトーナメント表を対戦枠ごとに照合する。大会開始や呼出の前に食い違いを見つけるために使う。
  function report(tid,event,fresh=false) {
    const baseline=original.get(tid,event);
    const saved=referenceFor.get(tid,event);
    const paper=saved?.hashes && JSON.parse(saved.hashes);
    const printed=source.get(tid,event);
    const reference=baseline && !fresh ? JSON.parse(baseline.manifest) : {};
    const ms=games.all(tid,event).filter(eligible);
    const seats=new Map(members.all(tid,event).map(e=>[e.id,e]));
    const bothSides=new Map();
    for (const e of seats.values()) {
      const no=e.bracket_number;
      if (!bothSides.has(no)) bothSides.set(no,new Set());
      bothSides.get(no).add(e.bracket_side);
    }
    const labelOf=e=>e && (bothSides.get(e.bracket_number).size>1 ?
      (e.bracket_side==="L"?"左":"右")+e.bracket_number : e.bracket_number);
    const grid=new Map(ms.map(m=>[key(m.bracket_round,m.bracket_pos),m]));
    const prefix=(/混合|ミックス/.test(event)?"X":/女子/.test(event)?"W":/男子/.test(event)?"M":"")+
      (/ダブルス|複/.test(event)?"D":"S")+"-"+hash([tid,event]).slice(0,5).toUpperCase();
    const labels=new Map(ms.map((m,i)=>[m.id,prefix+"-"+String(i+1).padStart(3,"0")]));
    const config=formats.all(tid);
    const tickets=new Map(sql.prepare(`SELECT p.*,c.serial AS checked FROM match_papers p
      LEFT JOIN paper_checks c ON c.mid=p.mid WHERE p.tid=? AND p.event=?`).all(tid,event).map(p=>[p.mid,p]));
    const last=ms.at(-1)?.bracket_round;
    const seen=new Set(), ids=new Set(), numbers=new Set(), checks=new Map();
    const manifest={};
    const rows=ms.map(m=>{
      const r=m.bracket_round, pos=m.bracket_pos, issues=[];
      const target=grid.get(key(r+1,Math.floor(pos/2))), slot=pos%2+1;
      const issue=msg=>{ if (!issues.includes(msg)) issues.push(msg); };
      if (grid.size!==ms.length || !Number.isInteger(pos) || pos<0 || pos>=2**(last-r) || !Number.isInteger(r))
        issue("試合の位置が重複または範囲外です");
      if (r===last ? (pos!==0 || m.next_match_id) : (!target || target.id!==m.next_match_id || m.next_slot!==slot)) issue(badRoute);
      const leaves=[],inputs=[],code=paperDraw.code(r,pos),ref=paper?.[code];
      let waiting=false, automatic=false, paths=0;
      const players=sides.map(s=>{
        const src=grid.get(key(r-1,pos*2+s-1)), actual=matchSlot(m,s);
        const expected=src ? result(src) : actual;
        const origin=src ? labels.get(src.id) : "";
        if (src) {
          inputs.push(paperDraw.code(r-1,pos*2+s-1)+"勝者");
          leaves.push(src.id);
          const prior=checks.get(src.id);
          paths+=prior?.paths || 0;
          if (prior?.issues.length) issue(origin+" の進出経路を確認してください");
          if (src.status!=="completed") {
            waiting=true;
            if (!empty(actual) || ["completed","on_table"].includes(m.status)) issue(origin+" の結果が未確定です");
          } else if (!expected || !same(expected,actual)) issue(origin+" の勝者と枠"+s+"が一致しません");
        } else {
          const e=seats.get(actual[0]);
          inputs.push(bye(actual)?"BYE":paperDraw.seat(e?.bracket_number,actual[2],actual[3],
            ref?.sides[s-1]?e?.bracket_side:""));
          leaves.push(hash([actual,e]));
          if (!bye(actual)) {
            paths++;
            if (!e || !actual[2]) issue("枠"+s+"の出場番号または進出元がありません");
            else {
              if (!(e.bracket_number>0) || numbers.has(labelOf(e))) issue("原本番号の欠落または重複");
              if (!e.known || actual[1]!==e.player_id || ((e.is_doubles || /ダブルス/.test(event)) &&
                (!e.partner_known || !e.partner_name))) issue("枠"+s+"の選手IDを照合してください");
              if (norm(actual[3])!==norm(e.team) && norm(actual[3])!==norm(e.team+(e.partner_team||""))) issue("枠"+s+"の所属と出場枠が一致しません");
              if (norm(actual[2])!==norm(e.name+(e.partner_name||""))) issue("枠"+s+"の氏名と出場枠が一致しません");
              for (const id of [e.player_id,e.partner_player_id].filter(Boolean)) {
                if (ids.has(id)) issue("同じ選手が複数の出場枠にいます");
                ids.add(id);
              }
              numbers.add(labelOf(e));
              seen.add(e.id);
            }
          }
        }
        if (bye(actual)) automatic=true;
        const entry=seats.get(actual[0]);
        return {no:labelOf(entry) || null,name:actual[2],team:actual[3],source:origin,from:src?.id,
          expected:expected && labelOf(seats.get(expected[0])),seed:!!(entry && (entry.entry_round>=3 || (!src && r>=3)))};
      });
      manifest[m.id]=hash([r,pos,m.round,m.match_no,m.next_match_id,m.next_slot,leaves]);
      if (paper && ref?.digest!==paperDraw.fingerprint(event,{code,inputs,round:m.round,
        next:paperDraw.destination(r,pos,last)})) issue(code+" の対戦が原本照合表と一致しません");
      if (!fresh && baseline && reference[m.id]!==manifest[m.id]) issue("照合済み原本から枠・氏名・所属・進出先が変更されています");
      if (m.status==="completed" && (!result(m) || (!m.is_walkover && !(m.winner_sets>m.loser_sets && m.loser_sets>=0))))
        issue("勝者またはゲーム数を確認してください");
      if (m.status==="waiting" && !waiting && !automatic) issue("両枠がそろっていますが呼出可能になっていません");
      checks.set(m.id,{issues,paths});
      const ticket=tickets.get(m.id);
      return {id:m.id,code:labels.get(m.id),round:m.round,position:pos+1,players,issues,waiting,automatic,
        next:labels.get(target?.id),nextId:target?.id,slot,status:m.status,table:m.table_no,token:operationToken({...m,tie_results:parseTie(m.tie_results)}),
        win:labelOf(seats.get(result(m)?.[0])),score:m.is_walkover ? (!m.winner_name?"両者棄権":automatic?"対戦なし":"不戦勝") :
          (m.status==="completed" ? m.winner_sets+"−"+m.loser_sets : ""),
        required:m.frozen ?? inherited(config,m),
        output:ticket?.code ? ticket.checked===ticket.serial?"checked":"unknown" : ticket?.queued?"queued":"none",
        serial:ticket?.code ? ticket.serial : 0,queued:!!ticket?.queued,paths,
        block:last-r===2 ? "ABCD"[pos] : last-r===1 && grid.has(key(last-2,3)) ? ["A対B","C対D"][pos] : ""};
    });
    // 起動時に旧大会から合成される移行シートは初回起動の有無で紙を失効させない。
    const digest=hash([tid,event,manifest,printed && printed.source!=="migration" ? [printed.rev_no,printed.sheet_hash] : null]);
    const problems=[];
    if (!saved && ["scheduled","preparation"].includes(getTournament(tid)?.status))
      problems.push("別読取の原本照合表がありません。照合表付きの組合せを取り込んでください");
    if (paper && Object.keys(paper).length!==rows.length) problems.push("原本照合表と試合数が一致しません");
    if (!rows.length) problems.push("トーナメントの試合がありません");
    if (printed?.tree_hash && printed.tree_hash!==canonicalStructHash(tid,event))
      problems.push("確定した割当表と進出先・出場枠が一致しません");
    if (!fresh && baseline && baseline.digest!==digest) problems.push("照合済みの原本と異なります");
    if (rows.length && rows.at(-1).paths!==seen.size) problems.push("決勝に到達しない出場枠があります");
    const errors=rows.filter(x=>x.issues.length);
    const revised=!!baseline && baseline.digest!==digest && !rows.some(m=>m.status==="on_table" || (m.status==="completed" && !m.automatic));
    return {event,rows,digest,manifest,paperChecked:!!paper,revision:baseline?.revision || 0,sourceRevision:printed?.rev_no || 0,revised,problems,entries:seen.size,
      ready:!errors.length && !problems.length,errors:errors.length,
      finished:rows.filter(x=>x.status==="completed").length,playing:rows.filter(x=>x.status==="on_table").length,
      waiting:rows.filter(x=>x.waiting).length};
  }
  // 結果入力後は同一大会の次戦1件だけ返す。原本との検証範囲は種目全体を維持する。
  function nextRow(tid, id) {
    const m = typeof id === "string" && getMatch(id);
    if (!m || m.tournament_id !== tid || !isFixed(m)) return failure("次戦を確認できません");
    const check = report(tid, m.event);
    if (check.problems.length) return failure(check.problems[0]);
    return check.rows.find(row => row.id === id) || failure("次戦を確認できません");
  }
  function list(tid,fresh=false) {
    const events = sql.prepare(`SELECT DISTINCT event FROM matches WHERE tournament_id=? AND bracket_round>0
      AND round NOT LIKE '%リーグ%' AND round NOT LIKE '%総当たり%' AND event NOT LIKE '%団体%'
      UNION SELECT event FROM match_originals WHERE tid=?
      UNION SELECT event FROM draw_references WHERE tid=? AND hashes IS NOT NULL ORDER BY event`).all(tid,tid,tid);
    return events.map(({event})=>{
      const {manifest,...data}=report(tid,event,fresh);
      return data;
    });
  }
  const approve = sql.transaction((tid, body)=>{
    const t=getTournament(tid);
    if (!t || !["ongoing","preparation","scheduled"].includes(t.status)) return failure("大会の状態を確認してください");
    const event=body.event;
    if (typeof event!=="string" || !event) return failure("種目を指定してください");
    const check=report(tid,event,true);
    if (body.digest!==check.digest || body.revision!==check.revision || !check.ready)
      return failure("原本照合を更新し、不一致と各試合の進出先を確認してください");
    if (check.revision && (!check.revised || body.recheck!==true)) return failure("既に原本が固定されています。試合中・結果登録後は固定し直せません");
    sql.prepare("UPDATE match_papers SET code=NULL,queued=NULL WHERE tid=? AND event=?").run(tid,event);
    sql.prepare("INSERT OR REPLACE INTO match_originals(tid,event,revision,digest,manifest) VALUES(?,?,?,?,?)")
      .run(tid,event,Math.max(check.revision+1,check.sourceRevision),check.digest,JSON.stringify(check.manifest));
    setBracketLock(tid,event,true);
    return {ok:true};
  });
  function startError(tid) {
    // 種目を丸ごと消した場合も、原本側の種目一覧から検出する。
    for(const check of list(tid)) {
      // 旧来のシステム内抽選には転記元の紙がない。出所不明はこの例外に含めない。
      const generated=referenceFor.get(tid,check.event)?.hashes===null;
      if (generated && !check.revision) continue;
      const issue=check.rows.find(r=>r.issues.length);
      const reason=check.problems[0] || issue?.issues[0] ||
        (!generated && !check.paperChecked && "別読取の原本照合表を付けて取り込んでください") ||
        (!check.revision && "「D 原本照合」で紙と確認して原本を固定してください");
      if(reason)return "大会を開始できません。「"+check.event+"」"+reason;
    }
    return "";
  }
  function closeError(tid) {
    if (!sql.prepare("SELECT 1 FROM match_originals WHERE tid=? LIMIT 1").get(tid)) return "";
    const bad=list(tid).find(x=>!x.revision || !x.ready || x.finished!==x.rows.length);
    return bad ? bad.event+" の原本照合・結果入力が完了していません。" : "";
  }
  function unlock(tid,event) {
    if (!original.get(tid,event)) return null;
    if (games.all(tid,event).some(m=>m.status==="on_table" || (m.status==="completed" &&
        !sides.some(s=>bye(matchSlot(m,s)))))) return failure("試合中・結果登録後は原本を解除できません");
    sql.transaction(()=>{
      sql.prepare("UPDATE match_originals SET digest='' WHERE tid=? AND event=?").run(tid,event);
      sql.prepare("UPDATE match_papers SET code=NULL,queued=NULL WHERE tid=? AND event=?").run(tid,event);
    })();
    return null;
  }
  const isFixed=m=>!!m && eligible(m) && !!original.get(m.tournament_id,m.event);
  // 一度の候補表示では種目ごとに原本を1回だけ読む。呼出時には必ず再照合する。
  function callOptions(tid, matches) {
    const checks=new Map();
    const fixed=new Set(sql.prepare("SELECT event FROM match_originals WHERE tid=?").all(tid).map(r=>r.event));
    const options=[];
    for (const m of matches) {
      if (m.tournament_id!==tid || m.status!=="pending" || m.pending_result) continue;
      if (!checks.has(m.event)) {
        const c=fixed.has(m.event) ? report(tid,m.event) : null;
        checks.set(m.event,c && {problems:c.problems,rows:new Map(c.rows.map(r=>[r.id,r]))});
      }
      const c=eligible(m) ? checks.get(m.event) : null;
      if (guard(m,c)) continue;
      const row=c?.rows.get(m.id);
      const {id,tournament_id,event,round,op_token,blocks,is_blocked,referee_required,referee_name,
        player1_name,player2_name,player1_team,player2_team,player1_bracket_number,player2_bracket_number}=m;
      options.push({id,tournament_id,event,round,op_token,blocks,is_blocked,referee_required,referee_name,
        player1_name,player2_name,player1_team,player2_team,player1_bracket_number,player2_bracket_number,
        paper_state:!row?"unfixed":row.serial?"issued":row.queued && printer.get(tid,Date.now())?"queued":"ready"});
    }
    return options;
  }
  function guard(m, check) {
    if (!m) return failure("試合が見つかりません");
    const tid=m.tournament_id;
    if (check===undefined ? isFixed(m) : check) {
      const c=check || report(tid,m.event), row=c.rows instanceof Map ? c.rows.get(m.id) : c.rows.find(x=>x.id===m.id);
      const reason=c.problems[0] || row?.issues[0] || ((!row || row.waiting || row.automatic) && "進出元の結果が未確定です");
      if (reason) return failure("原本照合　"+reason);
    }
    // 既存大会も、名前だけを先に記入した次戦・別ブロックへの送り込みは許さない。
    if (eligible(m)) {
      for (const src of parent.all(m.id)) {
        if (src.tournament_id!==tid || src.event!==m.event || src.bracket_round+1!==m.bracket_round ||
            Math.floor(src.bracket_pos/2)!==m.bracket_pos || src.bracket_pos%2+1!==src.next_slot) return failure(badRoute);
        const winner=result(src);
        if (!winner || !same(winner,matchSlot(m,src.next_slot))) return failure("前の試合の確定した勝者と一致しません");
      }
      if (m.next_match_id) {
        const next=getMatch(m.next_match_id);
        if (!next || next.tournament_id!==tid || next.event!==m.event || m.bracket_round+1!==next.bracket_round ||
            Math.floor(m.bracket_pos/2)!==next.bracket_pos || m.bracket_pos%2+1!==m.next_slot) return failure(badRoute);
      }
    }
    return null;
  }
  function signature(m) {
    return hash([m.id,m.tournament_id,m.event,m.bracket_round,m.bracket_pos,...sides.map(s=>matchSlot(m,s))]);
  }
  function printableRow(m) {
    if (!m || !["pending","on_table"].includes(m.status) || m.pending_result ||
        getTournament(m.tournament_id)?.status!=="ongoing") return failure("この試合は発行できません。最新の進行状況を確認してください");
    if (!isFixed(m)) return failure("D 原本照合で紙の組合せと照合し、種目を固定してください");
    if (sides.some(s=>!m["player"+s+"_name"] || bye(matchSlot(m,s)))) return failure("実際に対戦する両者が必要です");
    // 同じ発行・読取処理の中だけ検査済みの行を再利用し、次の操作では必ず再取得する。
    const check = report(m.tournament_id, m.event);
    return guard(m, check) || check.rows.find(x => x.id === m.id);
  }
  function detail(m, ticket, row) {
    const t=getTournament(m.tournament_id);
    const entries=members.all(t.id,m.event);
    const other=sql.prepare(`SELECT event,bracket_number AS no FROM entrants WHERE tournament_id=? AND event<>?
      AND (player_id=? OR partner_player_id=?) AND bracket_number>0 ORDER BY event`);
    const players = sides.map(s=>{
      const e=entries.find(e=>e.id===matchSlot(m,s)[0]);
      const person = (name,team,id)=>({name,team,other:other.all(t.id,m.event,id,id)});
      const people=[person(e.name,e.team,e.player_id)];
      if (e.partner_name) people.push(person(e.partner_name,e.partner_team||e.team,e.partner_player_id));
      return {...row.players[s-1],people};
    });
    return { ...row,players,referees:[m.referee_name,m.referee_partner_name].filter(Boolean),
      sameCourtReferee:t.enforce_referee_rule!==0 && !/団体|チーム/.test(m.event), tid:t.id, tournament:t.name, date:t.date, venue:t.venue, event:m.event,
      revision:ticket.revision, serial:ticket.serial, ticket:ticket.code, court:ticket.court,
      reporting:t.paper_report_revision%2===1 };
  }
  // 現在の対戦内容に紐づく対戦票を発行する。再発行前や対戦の訂正前の票を区別できるようにする。
  function issue(id, request) {
    const m=getMatch(id);
    if (!m || request.tid!==m.tournament_id || request.token!==operationToken(m)) return failure("試合が更新されました。再度照合してください");
    const row=printableRow(m);
    if (row.error) return row;
    const {revision}=original.get(m.tournament_id,m.event);
    const prev=paper.get(id);
    if (request.replace && (!prev?.code || request.replace!==prev.serial)) return expired();
    if (prev?.code && request.replace!==prev.serial) return failure("発行済みです。再発行する場合は古い用紙を回収してください");
    const code=randomBytes(12).toString("base64url");
    sql.prepare(`INSERT INTO match_papers(mid,tid,event,serial,code,revision,signature,court,issued_at)
      VALUES(?,?,?,1,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(mid) DO UPDATE SET
      serial=serial+1,code=excluded.code,revision=excluded.revision,signature=excluded.signature,
      court=excluded.court,issued_at=excluded.issued_at,queued=NULL`)
      .run(id,m.tournament_id,m.event,code,revision,signature(m),m.table_no||0);
    freeze.run(id,row.required);
    return detail(m,paper.get(id),{...row,queued:false,output:"unknown"});
  }
  function lookup(code, mid) {
    if (typeof code!=="string" || !/^[\w-]{16}$/.test(code)) return expired();
    const p=sql.prepare("SELECT * FROM match_papers WHERE code=?").get(code);
    if (!p || (mid && p.mid!==mid)) return expired();
    const m=getMatch(p.mid);
    if (!m || p.signature!==signature(m) || (p.court && p.court!==m.table_no) ||
        p.revision!==original.get(p.tid,p.event)?.revision) return expired();
    return {m,p};
  }
  function issued(tid,{id,serial,token}) {
    if (typeof id!=="string") return expired();
    const p=paper.get(id);
    if (!p?.code || p.tid!==tid || p.serial!==serial) return expired();
    const row=scan(p.code,id);
    return row.error || !token || row.token!==token ? expired() : row;
  }
  function scan(code, mid, verifyOnly=false, review=false) {
    const found=lookup(code,mid);
    if (found.error) return found;
    const {m,p}=found;
    if (review && m.status==="on_table" && m.pending_result) {
      // 本部専用の照合応答に、見た内容と承認に使う版を一緒に載せる。
      const row=report(p.tid,m.event).rows.find(x=>x.id===m.id);
      const pending=getPendingResult(m.id);
      if (!row || !pending) return failure("報告と最新の対戦票を本部で確認してください。");
      const {by,winner_slot,winner_sets,loser_sets,conflict}=pending;
      return {id:m.id,tid:p.tid,table_no:m.table_no,event:m.event,round:m.round,
        player1_name:m.player1_name,player2_name:m.player2_name,
        player1_bracket_number:row.players[0].no,player2_bracket_number:row.players[1].no,
        op_token:operationToken(m),pending:{by,winner_slot,winner_sets,loser_sets,conflict}};
    }
    const row=printableRow(m);
    return row.error || verifyOnly ? row : detail(m,p,row);
  }
  function setReporting(tid, revision, enabled) {
    if (!Number.isSafeInteger(revision) || typeof enabled!=="boolean" || (revision%2===1)===enabled)
      return failure("選手報告の受付状態を確認してください");
    const changed=sql.prepare(`UPDATE tournaments SET paper_report_revision=paper_report_revision+1
      WHERE id=? AND paper_report_revision=? AND (status='ongoing' OR ?=0)`).run(tid,revision,Number(enabled));
    return changed.changes ? {ok:true,enabled} : failure("大会の状態が変わりました。最新の設定を確認してください");
  }
  function scoreOf({left,right,required}) {
    if (![2,3].includes(required) || ![left,right].every(n=>Number.isInteger(n) && n>=0) ||
        Math.max(left,right)!==required || left===right) return failure("左右のゲーム数と先取数を確認してください");
    return {winner_slot:left>right?1:2,winner_sets:required,loser_sets:Math.min(left,right)};
  }
  // 公開回答は印刷した左右の原本番号と台だけ。大会、選手、審判の詳細を返さない。
  // 選手向け報告の対象とゲーム数を検査する。実送信では本部の確認用の報告を残す。
  function playerReport(body, submit) {
    const found=lookup(body.code);
    if (found.error) return expired();
    const {m,p}=found;
    const t=getTournament(p.tid);
    if (t?.status!=="ongoing" || t.paper_report_revision%2!==1)
      return failure("この大会では選手報告を受け付けていません。対戦票を本部にお渡しください。");
    if (m.status!=="on_table") return failure("台への呼び出し後にもう一度読み取ってください。");
    const receipt=hash([body.code,body.op_id,body.version,body.left,body.right,body.required]);
    if (m.pending_result) {
      if (submit && getPendingResult(m.id)?.receipt===receipt) return {ok:true,pending:true};
      return submit ? failure("すでに報告があります。上書きせず本部で確認してください。") : {pending:true};
    }
    const row=printableRow(m);
    if (row.error) return failure("用紙を照合できません。本部で確認してください。");
    const version=hash([row.token,p.serial,t.paper_report_revision]);
    if (!submit) return {table:m.table_no,numbers:row.players.map(x=>x.no),version,...(row.required?{required:row.required}:{})};
    if (body.version!==version || typeof body.op_id!=="string" || !/^[\w-]{16,64}$/.test(body.op_id))
      return failure("台または受付状態が変わりました。対戦票を読み直してください。");
    const score=scoreOf(body);
    if (score.error) return score;
    const result=setPendingResult(m.id,score,receipt);
    return result.error ? failure(result.error) : {ok:true,pending:true};
  }
  function validateResult(m, data, correction=false) {
    const protectedMatch=isFixed(m);
    if (data.by==="paper" && (!protectedMatch || lookup(paper.get(m.id)?.code,m.id).error))
      return failure("元の対戦票が失効しています。報告を却下し、最新の原本と照合してください。");
    if (data.both_absent !== undefined && (data.both_absent!==true || !protectedMatch)) return failure("両者棄権は照合済みの試合で指定してください");
    if (!protectedMatch && data.paper===undefined) return null;
    if (protectedMatch && !correction && m.status!=="on_table" && !(m.status==="pending" && (data.walkover || data.both_absent)))
      return failure("この試合はまだ呼び出されていないか、すでに結果が登録されています");
    if (correction && protectedMatch && m.status!=="completed") return failure("結果が確定した試合だけを訂正できます");
    if (protectedMatch && getTournament(m.tournament_id)?.status!=="ongoing") return failure("進行中の大会ではありません");
    if (data.sets!==undefined && !Array.isArray(data.sets)) return failure("ゲームの記録が正しくありません");
    if (data.walkover!==undefined && typeof data.walkover!=="boolean") return failure("不戦勝の指定を確認してください");
    if (data.sets?.length) {
      if (data.sets.length>17 || data.sets.some(g=>!Array.isArray(g) || g.length!==2 ||
          g[0]===g[1] || g.some(n=>!Number.isInteger(n) || n<0))) return failure("各ゲームの点数を確認してください");
      const wins=data.sets.filter(g=>g[data.winner_slot-1]>g[2-data.winner_slot]).length;
      const losses=data.sets.length-wins;
      if ((data.winner_sets!=null && data.winner_sets!==wins) || (data.loser_sets!=null && data.loser_sets!==losses))
        return failure("各ゲームの得点と勝敗が一致しません");
      data.winner_sets=wins;
      data.loser_sets=losses;
    }
    if (protectedMatch && !data.walkover && !data.both_absent) {
      const required=requiredFor(m);
      if (required && data.winner_sets!==required) return failure("この試合は"+(required*2-1)+"ゲーム制です。"+required+"ゲーム先取で確認してください");
      const last=data.sets?.at(-1);
      if (required && last && last[data.winner_slot-1]<=last[2-data.winner_slot])
        return failure("先取数に達した後のゲームが含まれています");
    }
    if (data.paper!==undefined) {
      const checked=scan(data.paper,m.id,true);
      if (checked.error) return checked;
      if (correction || m.status!=="on_table" || data.if_match!==checked.token) return failure("呼び出し後の最新の対戦票を確認してください");
      if (!data.walkover && !data.both_absent && (![2,3].includes(data.winner_sets) || data.winner_sets!==data.required))
        return failure("規定のゲーム数に達していません");
    }
    if (protectedMatch && data.both_absent!==true && ![1,2].includes(data.winner_slot)) return failure("勝者を選んでください");
    if (data.both_absent || data.walkover) {
      if (data.winner_sets || data.loser_sets || data.sets?.length || (data.both_absent && data.winner_slot)) return failure("棄権時にはゲーム数を記入できません");
    } else if (!Number.isInteger(data.winner_sets) || !Number.isInteger(data.loser_sets) ||
        !(data.winner_sets>data.loser_sets && data.loser_sets>=0 && data.winner_sets<=9)) return failure("勝者・敗者のゲーム数を確認してください");
    return null;
  }
  // 印刷設定は1大会につき本部端末1台。紙が詰まった場合も再送だけで二重発行しない。
  const printer=sql.prepare("SELECT * FROM match_printers WHERE tid=? AND expires>?");
  function enqueue(id) {
    const m=getMatch(id);
    if (!m || !printer.get(m.tournament_id,Date.now()) || !isFixed(m) ||
        !["pending","on_table"].includes(m.status) || paper.get(id)?.code) return;
    sql.prepare(`INSERT INTO match_papers(mid,tid,event,revision,queued) VALUES(?,?,?,0,?)
      ON CONFLICT(mid) DO UPDATE SET queued=excluded.queued`).run(id,m.tournament_id,m.event,Date.now());
  }
  const claim=sql.transaction((tid,{device,action,mode})=>{
    if (typeof device!=="string" || !/^[\w-]{16,60}$/.test(device)) return failure("本部端末を選択してください");
    const lease=printer.get(tid,Date.now());
    if (lease && lease.device!==device) return failure("別の本部端末が自動印刷中です");
    if (!["start","next","stop"].includes(action)) return failure("印刷の操作を選択してください");
    if (action==="stop") {
      sql.prepare("DELETE FROM match_printers WHERE tid=?").run(tid);
      return {ok:true};
    }
    if (!lease && action!=="start") return failure("自動印刷が停止しました。未発行の試合を確認してください");
    sql.prepare("INSERT OR REPLACE INTO match_printers(tid,device,expires) VALUES(?,?,?)").run(tid,device,Date.now()+45000);
    if (action==="start") return {ok:true};
    const job=sql.prepare(`SELECT p.mid FROM match_papers p JOIN matches m ON m.id=p.mid
      WHERE p.tid=? AND p.queued IS NOT NULL AND p.code IS NULL AND COALESCE(m.pending_result,'')=''
        AND (m.status='on_table' OR (m.status='pending' AND ?=1))
      ORDER BY m.status='on_table' DESC,p.queued,p.mid LIMIT 1`).get(tid,mode==="advance"?1:0);
    if (!job) return {ok:true};
    const m=getMatch(job.mid);
    return issue(m.id,{tid,token:operationToken(m)});
  });
  return { list,nextRow,approve,startError,saveReference,closeError,callOptions,guard,isFixed,unlock,issue:sql.transaction(issue),scan,validateResult,enqueue,claim,
    hasPrinter:tid=>!!printer.get(tid,Date.now()),hasTicket:id=>!!paper.get(id)?.code,
    issued,checkOutput,rules,setRule,requiredFor,
    freezeFormat:m=>{if(isFixed(m)) freeze.run(m.id,requiredFor(m));},
    setReporting,scoreOf,openReport:body=>playerReport(body,false),submitReport:sql.transaction(body=>playerReport(body,true)).immediate };
};
