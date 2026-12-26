"use strict";

// マイ番号や監督の購読とは別に、公開大会と端末の組ごとに応援する選手をまとめる。
function create(sqlite) {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS spectator_push (
    tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL, subscription TEXT NOT NULL, players TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(tournament_id,endpoint)
  )`);
  const expire = sqlite.prepare("DELETE FROM spectator_push WHERE expires<=?");
  const save = sqlite.prepare(`INSERT INTO spectator_push VALUES (?,?,?,?,?)
    ON CONFLICT(tournament_id,endpoint) DO UPDATE SET players=excluded.players,expires=excluded.expires
    WHERE subscription=excluded.subscription`);
  const drop = sqlite.prepare("DELETE FROM spectator_push WHERE tournament_id=? AND endpoint=? AND subscription=?");
  const eligible = `SELECT subscription, players FROM spectator_push
    WHERE tournament_id=? AND expires>? AND EXISTS (SELECT 1 FROM json_each(players) WHERE value IN (?,?,?,?))`;
  const rows = sqlite.prepare(eligible);
  // デモの再現では、通常と同じ選手照合に端末の完全一致を加え、他の観客を抽出しない。
  const own = sqlite.prepare(eligible+" AND endpoint=? AND subscription=?");
  const member = sqlite.prepare(`SELECT 1 FROM matches m
    LEFT JOIN entrants a ON a.id=m.player1_entrant_id AND a.tournament_id=m.tournament_id
    LEFT JOIN entrants b ON b.id=m.player2_entrant_id AND b.tournament_id=m.tournament_id
    WHERE m.tournament_id=? AND ? IN (m.player1_id,m.player2_id,a.partner_player_id,b.partner_player_id) LIMIT 1`);
  const current = sqlite.prepare("SELECT players FROM spectator_push WHERE tournament_id=? AND endpoint=? AND expires>?");
  const lookup = sqlite.prepare(`SELECT players, expires FROM spectator_push
    WHERE tournament_id=? AND endpoint=? AND subscription=? AND expires>?`);
  const remove = (id,sub)=>drop.run(id,sub.endpoint,JSON.stringify(sub));
  expire.run(Date.now());
  const cleanup = setInterval(()=>expire.run(Date.now()),3600000);
  cleanup.unref();
  return {
    remove,
    // 端末の購読情報が一致したときだけ件数と期限を返し、選手や他の端末の情報は返さない。
    status(id,sub,players) {
      const row=lookup.get(id,sub.endpoint,JSON.stringify(sub),Date.now());
      if (!row) return {registered:false};
      const saved=JSON.parse(row.players);
      return {registered:true,count:saved.length,expires:row.expires,
        same:saved.length===players.length && saved.every(pid=>players.includes(pid))};
    },
    update(id,sub,players) {
      if (!players.length) { remove(id,sub); return {ok:true}; }
      if (players.some(pid=>!member.get(id,pid))) return {error:"この大会の組み合わせから選手を選び直してください。"};
      const expires = Date.now()+7*86400000;
      if (!save.run(id,sub.endpoint,JSON.stringify(sub),JSON.stringify(players),expires).changes)
        return {error:"端末の通知設定を確認してください。"};
      return {ok:true,expires};
    },
    // 配信待ちの間に端末が解除・変更したら、変更前の通知を送らない。
    stillActive(id,sub,players) {
      const row=current.get(id,sub.endpoint,Date.now());
      return row?.players===JSON.stringify(players);
    },
    ownPlayers(id,ids,sub) {
      const row=own.get(id,Date.now(),...ids,sub.endpoint,JSON.stringify(sub));
      return row && JSON.parse(row.players);
    },
    targets(id,ids) {
      return rows.all(id,Date.now(),...ids).map(row=>({sub:JSON.parse(row.subscription),players:JSON.parse(row.players)}));
    },
  };
}

// 公開中の出場名だけを使う。姓名の境界がなければ推測でフルネームを出さない。
function side(db,m,n) {
  const key = "player"+n;
  const entrant = m[key+"_entrant_id"] && db.getEntrant(m[key+"_entrant_id"]);
  const e = entrant && entrant.tournament_id===m.tournament_id ? entrant : {};
  const [first,second] = (m[key+"_name"] || "").split(" / ");
  const family = (name,surname)=>{
    const full = (name || "").trim(), parts = full.split(/\s+/u);
    if (surname && full.startsWith(surname) && surname.length<full.length && !/\s/.test(surname)) return surname;
    return parts.length>1 ? parts[0] : "詳細で確認";
  };
  const surnames = [family(first || e.name,e.surname)];
  if (second || e.partner_name || e.partner_player_id) surnames.push(family(second || e.partner_name,e.partner_surname));
  return {ids:[m[key+"_id"] || null,e.partner_player_id || null],label:surnames.join("・")};
}

// テストでも通常と同じ姓名分離と試合へのリンクを使い、通知の上書きだけを分離する。
function message(m,a,b,players,test,testId) {
  const left=a.ids.some(pid=>players.includes(pid)), right=b.ids.some(pid=>players.includes(pid));
  const opponent=left && right ? a.label+" 対 "+b.label : "対戦相手　"+(right ? a : b).label;
  return JSON.stringify({
    testId,
    title:test==="call" ? "【デモ呼出】"+m.table_no+"番台" : test ? "【テスト】"+m.table_no+"番台" : m.table_no+"番台に呼び出されました",
    body:opponent,
    url:"/viewer/live/?t="+encodeURIComponent(m.tournament_id)+"&match="+encodeURIComponent(m.id)+(test?"&test=1":"")+
      (test==="call"?"#call="+testId:""),
    tag:(test==="call"?"ktta-demo-":test?"ktta-test-":"ktta-watch-")+m.id,
  });
}

// テストは端末から受け取った購読先1件に限定する。応援リストの読み書きや呼出処理は行わない。
async function sendTest(db,m,sub,player,send,testId) {
  const body=message(m,side(db,m,1),side(db,m,2),player?[player]:[],true,testId);
  await send(sub,body,{timeout:8000,TTL:120,urgency:"high"});
  return JSON.parse(body).body;
}

// 実際の呼出とデモで対戦相手の決定、送信設定、リンク生成を共通にする。
async function deliverCall(m,a,b,players,sub,send,testId) {
  const body=message(m,a,b,players,testId?"call":false,testId);
  await send(sub,body,{timeout:8000,TTL:120,urgency:"high"});
  return body;
}

// 公開端末から台割や試合状態は変更せず、進行台の呼び出しを登録端末だけに再現する。
async function replayCall(db,m,sub,player,send,testId) {
  const a=side(db,m,1),b=side(db,m,2),ids=[...a.ids,...b.ids];
  if (!player || !ids.includes(player)) return null;
  const players=db.spectatorPush.ownPlayers(m.tournament_id,ids,sub);
  if (!players?.includes(player)) return null;
  return JSON.parse(await deliverCall(m,a,b,players,sub,send,testId)).body;
}

async function notify(db,m,send) {
  if (m.status!=="on_table" || !m.table_no) return;
  const id = m.tournament_id, a=side(db,m,1), b=side(db,m,2);
  const targets = db.spectatorPush.targets(id,[...a.ids,...b.ids]);
  // 同じ試合を複数人登録していても、端末ごとに通知は一度だけ。
  for (let i=0;i<targets.length;i+=10) {
    if (i) {
      const latest=db.getMatch(m.id);
      if (!db.getTournamentMeta(id)?.public_view_enabled || latest?.status!=="on_table" ||
          latest.table_no!==m.table_no || latest.called_at!==m.called_at ||
          latest.player1_entrant_id!==m.player1_entrant_id || latest.player2_entrant_id!==m.player2_entrant_id) return;
    }
    await Promise.all(targets.slice(i,i+10).map(async ({sub,players})=>{
      if (i && !db.spectatorPush.stillActive(id,sub,players)) return;
      try { await deliverCall(m,a,b,players,sub,send); }
      catch (e) {
        if ([404,410].includes(e.statusCode)) db.spectatorPush.remove(id,sub);
        else console.warn("[観戦通知] 配信できませんでした",Number(e.statusCode)||0);
      }
    }));
  }
}

module.exports = {create,notify,sendTest,replayCall};
