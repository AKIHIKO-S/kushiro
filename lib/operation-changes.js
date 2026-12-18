"use strict";
const {createHash}=require("node:crypto");
// 端末が保持する名簿・対戦を再利用する。サーバー側には前回の行のハッシュと順番だけを残す。
const cache=new Map();
const digest=x=>createHash("sha256").update(JSON.stringify(x)).digest("base64url");
const keys=["on_table","callable","recent_finished","player_progress"];
module.exports=function changes(state,since) {
  const tid=state.tournament.id;
  const base=cache.get(since);
  const previous=base?.tid===tid ? base : null;
  const hashes={tid};
  const data={...state};
  for (const k of keys) {
    const indices=previous?.[k];
    const positions=new Map();
    data[k]=state[k].map((row,i)=>{
      const hash=digest(row);
      positions.set(hash,i);
      return indices?.get(hash) ?? row;
    });
    hashes[k]=positions;
  }
  // 台配置と進行中の一覧に同じ試合を二度載せない。複数台を使う団体戦も同様。
  const active=new Map(state.on_table.map((m,i)=>[m,i]));
  data.tables=state.tables.map(t=>({...t,match:active.get(t.match) ?? t.match}));
  const stamp=digest([tid,...keys.map(k=>Array.from(hashes[k]))]);
  cache.set(stamp,hashes);
  if (cache.size>6) cache.delete(cache.keys().next().value);
  return {base:previous?since:null,stamp,data};
};
