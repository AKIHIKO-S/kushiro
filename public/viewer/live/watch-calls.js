"use strict";

// 進行中の対戦だけを候補にする。画面を閉じて通知から戻っても、試合と送信ごとの番号で続きを判定する。
function watchDemoCalls({read,register,send}) {
  const h=TT.h,el=id=>document.getElementById(id);
  const panel=el("watchCalls"),save=el("callRegister"),note=el("callNote");
  const initial=new URLSearchParams(location.search);
  const linkId=new URLSearchParams(location.hash.slice(1)).get("call");
  const kinds=["シングルス","ダブルス","混合ダブルス"];
  const rows=kinds.map((kind,i)=>{
    const select=h("select",{"aria-label":kind+"の応援選手",className:"lv-select",onChange:render});
    const action=h("button",{className:"lv-btn",type:"button","aria-label":kind+"の呼び出しを試す",
      onClick:()=>{if (!action.disabled) send(row);}},"呼び出す");
    const status=h("span",{});
    const row={select,action,status,options:[],i};
    el("callRows").append(h("div",{className:"call-row"},
      h("div",{},h("strong",{},kind),status),select,action));
    return row;
  });
  let tournament,stamp,auto=initial.get("calls")==="1" || !!linkId;
  const key=i=>"ktta.demo.call."+tournament+"."+i;
  const choice=row=>row.options[row.select.selectedIndex];
  const proposed=()=>new Set([...read().players,...rows.map(r=>choice(r)?.player).filter(Boolean)]);
  function stored(i) {
    try { return JSON.parse(localStorage.getItem(key(i))); } catch { return null; }
  }
  function reset(id) {
    tournament=id;
    panel.hidden=true;
    panel.open=false;
    note.textContent="";
    stamp=null;
    for (const r of rows) {
      r.options=[];
      r.select.replaceChildren();
      r.last=id?stored(r.i):null;
    }
  }
  function render() {
    if (panel.hidden) return;
    const {players,busy,verified,supported}=read();
    let opened=0;
    for (const r of rows) {
      const c=choice(r),last=r.last;
      const registered=c && verified && players.has(c.player);
      const same=c && last && c.m.id===last.match && c.slot===last.slot;
      const done=same && last.opened;
      if (done) opened++;
      r.select.disabled=!c || busy;
      r.action.disabled=!registered || busy;
      r.action.classList.toggle("active",!!registered && !done);
      r.action.textContent=done?"もう一度":"呼び出す";
      r.status.textContent=!c?"進行中の試合なし":done?"試合を確認済み":same && last.sent?"通知をタップ":
        registered?"登録済み":players.has(c.player)?"登録を確認":"未登録";
    }
    const list=proposed(),added=list.size-players.size;
    save.hidden=verified && !added;
    save.classList.toggle("active",!!added && supported && list.size<=20);
    el("callHelp").hidden=supported;
    save.disabled=busy || !list.size || list.size>20 || !supported || !rows.some(choice);
    save.textContent=list.size>20?"応援は合計20人まで":added?added+"人を応援に追加して通知をオン":"選んだ選手の通知をオン";
    el("callProgress").textContent=opened+" / 3種目を確認";
  }
  function sync(s) {
    panel.hidden=!s.watch_demo;
    if (panel.hidden) return;
    if (auto) {panel.open=true;auto=false;}
    if (!panel.open) return;
    // 定期更新で選手の選択やスクロールをリセットしない。
    const options=[[],[],[]];
    for (const m of s.on_table) {
      const i=/混合|ミックス/.test(m.event)?2:/ダブルス/.test(m.event)?1:/シングルス/.test(m.event)?0:-1;
      if (i<0 || !m.table_no || !m.player1_name || !m.player2_name) continue;
      for (const side of [1,2]) {
        const k="player"+side, names=m[k+"_name"].split(" / ");
        for (const partner of [true,false]) {
          const player=m[k+(partner?"_partner_id":"_id")];
          const name=m[k+(partner?"_partner_name":"_main_name")] || names[+partner];
          const slot=2*(side-1)+Number(partner);
          if (player && name) options[i].push({m,player,slot,label:m.table_no+"番台　"+name});
        }
      }
    }
    const next=JSON.stringify(options.map(list=>list.map(c=>[c.m.id,c.player,c.slot,c.label])));
    if (stamp!==next) {
      stamp=next;
      const {players}=read();
      for (const r of rows) {
        const before=choice(r),list=options[r.i];
        const pick=list.find(c=>before && c.player===before.player && c.m.id===before.m.id) ||
          list.find(c=>c.m.id===r.last?.match && c.slot===r.last.slot && players.has(c.player)) ||
          list.find(c=>players.has(c.player)) || list[0];
        r.options=list;
        r.select.replaceChildren(...list.map((c,i)=>h("option",{value:i,selected:c===pick},c.label)));
      }
    }
    render();
  }
  function progress(row,id,stage) {
    const c=choice(row);
    if (stage==="start") row.last={id,match:c.m.id,slot:c.slot};
    else if (row.last?.id===id) {
      if (stage==="sent") row.last.sent=true;
      if (stage==="opened") row.last.opened=true;
    } else return;
    try { localStorage.setItem(key(row.i),JSON.stringify(row.last)); } catch {}
    render();
  }
  function opened(m) {
    const row=rows.find(r=>linkId && r.last?.id===linkId && r.last.match===m.id);
    if (!row) return false;
    progress(row,linkId,"opened");
    return true;
  }
  window.addEventListener("storage",e=>{
    const row=rows.find(r=>key(r.i)===e.key);
    if (row) {row.last=stored(row.i);render();}
  });
  el("callHelp").onclick=()=>{
    el("watchGuide").open=true;
    document.querySelector("#watchGuide summary").focus();
  };
  save.onclick=()=>{if (!save.disabled) register([...proposed()]);};
  panel.ontoggle=()=>{const s=read().state;if(panel.open && s) sync(s);};
  return {reset,sync,render,choice,progress,opened,note};
}
