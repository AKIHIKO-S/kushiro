"use strict";

// 氏名の一致で追いかけると同姓同名やペア変更で別人を呼ぶため、公開対戦の選手IDだけを保存する。
const LVWatch = (()=>{
  const {h}=TT;
  const byId=id=>document.getElementById(id);
  const button=(label,action,active=false)=>h("button",{type:"button",className:"lv-btn"+(active?" active":""),onClick:action},label);
  const initial=new URLSearchParams(location.search);
  let matchId=initial.get("match"), tournament, panel, state, expires=0, selected=new Set();
  const key=id=>"ktta.follow."+id;
  const apiPath=id=>"/api/public/tournaments/"+encodeURIComponent(id);
  const status=byId("watchStatus");
  const supported=()=>window.isSecureContext && "Notification" in window && "PushManager" in window && "serviceWorker" in navigator;
  const enabled=()=>expires>Date.now() && supported() && Notification.permission==="granted";
  let renewing=null;
  const renew=byId("watchRenew"), renewal=byId("watchRenewResult");
  const check=watchCheck({
    supported,
    read:()=>({demo:!!state?.watch_demo,players:[...selected],expires,busy:!!renewing || !!sending}),
    updateLabel
  });
  const calls=watchDemoCalls({
    read:()=>({state,players:selected,busy:!!sending || !!renewing,verified:enabled() && check.confirmed()===true,
      supported:supported() && Notification.permission!=="denied"}),
    register:players=>registerPlayers(players,true),
    send:row=>sendTest(row)
  });
  function updateLabel() {
    calls.render();
    const label=!enabled()?"オフ":check.confirmed()===true?"中":"を確認";
    byId("watchPlayers").textContent=selected.size ? "応援 "+selected.size+"人・通知"+label : "応援・通知";
  }
  const ids=m=>[m.player1_id,m.player1_partner_id,m.player2_id,m.player2_partner_id];
  async function matches(id) {
    const res=await fetch(apiPath(id)+"/matches",{cache:"no-store"});
    if (!res.ok) throw Error();
    return res.json();
  }
  function select(id) {
    panel?.close();
    tournament=id;
    state=null;
    testBox.hidden=true;
    result.textContent="";
    send.disabled=false;
    sending=null;
    renewing=null;
    byId("watchPlayers").disabled=false;
    delete status.dataset.stamp;
    status.replaceChildren();
    byId("watchNav").hidden=!id;
    let record;
    try { record=JSON.parse(localStorage.getItem(key(id))); } catch {}
    selected=new Set(Array.isArray(record?.players)?record.players:[]);
    expires=record?.expires || 0;
    calls.reset(id);
    check.reset(id);
    updateLabel();
    if (id && enabled()) check.inspect();
  }
  function sync(s) {
    const changed=state?.watch_demo!==s.watch_demo;
    state=s;
    syncTest(s);
    calls.sync(s);
    if (changed) check.render();
    updateLabel();
    const active=selected.size?s.on_table.filter(m=>ids(m).some(pid=>selected.has(pid))):[];
    const stamp=JSON.stringify(active.map(m=>[m.id,m.table_no,m.player1_name,m.player2_name]));
    if (status.dataset.stamp!==stamp) {
      status.dataset.stamp=stamp;
      status.replaceChildren(...active.map(m=>button(m.table_no+"番台　"+m.player1_name+" 対 "+m.player2_name,
        ()=>LV.showMatchDetail(state.on_table.find(x=>x.id===m.id)||m))));
    }
    if (matchId && initial.get("t")===tournament) {
      const target=matchId, id=tournament;
      matchId=null;
      queueMicrotask(async()=>{
        let m=[...s.on_table,...s.recent_finished].find(x=>x.id===target);
        if (!m) {
          try { m=(await matches(id)).find(x=>x.id===target && ["on_table","completed"].includes(x.status)); } catch {}
        }
        if (id!==tournament) return;
        if (m) LV.showMatchDetail(m,s.watch_demo && initial.get("test")==="1");
        else status.append("通知の試合は現在表示できません。最新の台配置をご確認ください。");
      });
    }
  }
  // 登録直後には別スコープのサービスワーカーが有効な場合がある。観戦専用の有効化を待つ。
  // 配信先の失効を返された端末だけを作り直す。他の大会でも使える購読を不用意に解除しない。
  const invalidKey="ktta.watch.invalid";
  let invalid="";
  try { invalid=localStorage.getItem(invalidKey) || ""; } catch {}
  async function signature(sub) {
    const bytes=new TextEncoder().encode(sub.endpoint);
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))));
  }
  async function subscription(turnOn,repair=false) {
    if (!supported()) throw Error("この端末では通知を利用できません。");
    if (turnOn && Notification.permission!=="granted" && (await Notification.requestPermission())!=="granted")
      throw Error("端末で通知を許可するか、画面だけで応援してください。");
    const reg=await navigator.serviceWorker.register("/viewer/live/sw.js",{scope:"/viewer/live/"});
    if (!reg.active) {
      const worker=reg.installing || reg.waiting;
      await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error("通知の準備ができません。もう一度お試しください。")),12000);
        function check() {
          if (worker?.state==="activated") {clearTimeout(timeout);resolve();}
        }
        worker?.addEventListener("statechange",check);
        check();
      });
    }
    const old=await reg.pushManager.getSubscription();
    if (!turnOn) return old;
    if (old && !(old.expirationTime && old.expirationTime<=Date.now()) &&
        !(invalid && invalid===await signature(old))) return old;
    if (old && !repair) throw Error("通知先が失効しました。「通知の状態を確認」から再登録してください。");
    const config=await (await fetch("/api/push/vapid-public-key",{cache:"no-store"})).json();
    if (!config.enabled || !config.key) throw Error("この大会では通知が利用できません。");
    const bytes=atob(config.key.replace(/-/g,"+").replace(/_/g,"/"));
    if (old) await old.unsubscribe();
    const sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:Uint8Array.from(bytes,c=>c.charCodeAt(0))});
    if (invalid) {
      invalid="";
      try { localStorage.removeItem(invalidKey); } catch {}
    }
    return sub;
  }
  // 応援登録前でも実機で試せるよう、公開中のデモの進行台だけを対象にする。
  const testBox=byId("watchTest"), send=byId("watchTestSend"), result=byId("watchTestResult");
  let sending=null;
  function testMatch(s) {
    const active=s.on_table.filter(m=>m.table_no && m.player1_name && m.player2_name);
    return active.find(m=>ids(m).some(id=>selected.has(id))) ||
      active.find(m=>m.event.includes("混合")) || active[0];
  }
  function syncTest(s) {
    testBox.hidden=!s.watch_demo;
    if (!s.watch_demo || sending) return;
    const m=testMatch(s);
    send.disabled=!m || !!renewing;
    byId("watchTestMatch").textContent=m?m.table_no+"番台　"+m.event:"テストできる試合がありません";
  }
  send.onclick=()=>sendTest();
  async function sendTest(row) {
    if (sending || renewing || !state?.watch_demo) return;
    const choice=row && calls.choice(row);
    const m=row?choice?.m:testMatch(state);
    if (!m) return;
    const token=sending=Symbol();
    const testId=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
    renewal.textContent="";
    check.record(testId,"preparing");
    let phase="subscription";
    const id=tournament;
    const player_id=choice?.player || ids(m).find(pid=>selected.has(pid));
    if (row) calls.progress(row,testId,"start");
    const output=row?calls.note:result;
    byId("watchPlayers").disabled=true;
    send.disabled=true;
    output.textContent="通知を準備しています…";
    try {
      if (!supported()) throw Error("このブラウザでは通知を利用できません。iPhoneはSafariの共有からホーム画面に追加して開き、AndroidはChromeでお試しください。");
      if (Notification.permission==="denied") throw Error("端末の設定でこのサイトの通知を許可してからお試しください。");
      const sub=await subscription(true);
      if (sending!==token) return;
      if (!sub) throw Error("通知先を登録できませんでした。通知の状態を確認してください。");
      phase="network";
      check.record(testId,"sending");
      output.textContent="テスト通知を送信中…";
      const res=await fetch(apiPath(id)+(row?"/watch/call":"/watch/test"),{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({test_id:testId,match_id:m.id,table_no:m.table_no,player_id,subscription:sub.toJSON()}),
        signal:AbortSignal.timeout(15000)});
      const r=await res.json();
      if (sending!==token) return;
      if (!res.ok || !r.ok) {
        phase=r.registration?"registration":({400:"invalid",409:"changed",410:"expired",429:"busy",503:"disabled"})[res.status] || "failed";
        if (phase==="expired") {
          invalid=await signature(sub);
          try { localStorage.setItem(invalidKey,invalid); } catch {}
        }
        throw Error(r.error || "テスト通知を送信できませんでした。");
      }
      if (row) calls.progress(row,testId,"sent");
      check.record(testId,"accepted");
      output.textContent="配信サービスが受け付けました。「"+r.table_no+"番台　"+r.opponent+"」の通知をタップして、この試合が開くか確認してください。";
    } catch(e) {
      if (sending!==token) return;
      if (!supported()) phase="unsupported";
      else if (Notification.permission==="denied") phase="denied";
      else if (Notification.permission!=="granted") phase="permission";
      check.record(testId,phase);
      output.textContent=e.name==="Error"?e.message:"送信を確認できませんでした。通信状態と端末の通知設定を確認してください。";
    } finally {
      if (sending===token) {
        sending=null;
        byId("watchPlayers").disabled=false;
        syncTest(state);
        check.inspect();
      }
    }
  }
  // 通知先だけを直すときに空の選手リストを送ると、大会側では解除になるため送らない。
  async function savePlayers(id,players,push,token) {
    let until=0;
    const sub=push || expires>Date.now()?await subscription(push,push):null;
    if (id!==tournament || (token && token!==renewing)) return;
    if (push && !sub) throw Error("端末で通知先を取得できませんでした。");
    if (push && !players.length) return true;
    if (sub) {
      const res=await fetch(apiPath(id)+"/watch",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({players:push?players:[],subscription:sub.toJSON()}),signal:AbortSignal.timeout(15000)});
      const r=await res.json();
      if (!res.ok || !r.ok) throw Error(r.error || "保存に失敗しました。");
      until=r.expires || 0;
    }
    let stored=true;
    try {localStorage.setItem(key(id),JSON.stringify({players,expires:until}));} catch { stored=false; }
    if (id!==tournament || (token && token!==renewing)) return;
    selected=new Set(players);
    expires=until;
    if (state) sync(state);
    return stored;
  }
  renew.onclick=()=>registerPlayers([...selected],false);
  async function registerPlayers(players,demo) {
    if (renewing || sending || !tournament || (!players.length && demo)) return;
    const token=renewing=Symbol(),id=tournament;
    const output=demo?calls.note:renewal;
    calls.render();
    byId("watchPlayers").disabled=send.disabled=renew.disabled=true;
    output.textContent="通知先を確認しています…";
    try {
      const stored=await savePlayers(id,players,true,token);
      if (renewing!==token) return;
      await check.inspect();
      if (renewing!==token) return;
      const ok=players.length?check.confirmed():check.hasDevice();
      if (ok) {
        result.textContent="";
        check.renewed();
      }
      output.textContent=(ok?(players.length?players.length+"人の応援通知を"+(demo?"登録しました。":"再登録しました。"):"この端末の通知先を確認しました。")+
        (demo?"試したい種目の「呼び出す」を押してください。":state?.watch_demo?"「テスト通知を送る」で受信を確認してください。":""):
        "登録状態を確認できません。「再確認」を押してください。")+
        (stored?"":"端末に応援設定を保存できませんでした。");
    } catch(e) {
      if (renewing!==token) return;
      output.textContent=e.name==="Error"?e.message:"登録できませんでした。通信状態と通知の許可を確認してください。";
      await check.inspect();
    } finally {
      if (renewing===token) {
        renewing=null;
        byId("watchPlayers").disabled=false;
        if (state) syncTest(state);
        calls.render();
        check.render();
      }
    }
  }
  function roster(rows) {
    const players=new Map();
    for (const m of rows) for (const k of ["player1","player2"]) {
      const parts=(m[k+"_name"]||"").split(" / ");
      for (const partner of [false,true]) {
        const id=m[k+(partner?"_partner_id":"_id")];
        const name=m[k+(partner?"_partner_name":"_main_name")] || parts[+partner];
        if (!id || !name || name==="BYE") continue;
        const teams=(m[k+"_team"]||"").split(" / ");
        if (!players.has(id)) players.set(id,{id,name,team:teams[+partner]||teams[0],events:new Set()});
        const number=m[k+"_bracket_number"];
        players.get(id).events.add(m.event+(number?" "+number+"番":""));
      }
    }
    return [...players.values()];
  }
  function choices(dialog,body,rows,id) {
    const all=roster(rows), draft=new Set(selected);
    const search=h("input",{type:"search",placeholder:"選手名・所属・種目","aria-label":"応援する選手を検索",onInput:render});
    const list=h("div",{className:"watch-list"});
    const msg=h("div",{role:"alert"});
    const count=h("strong",{"aria-live":"polite"});
    let only=false;
    const filter=button("選択中を見る",()=>{only=!only; search.value=""; render();});
    const on=button("通知をオンにする",()=>save(true),true);
    const off=button("画面だけで応援",()=>save(false));
    const notice=h("p",{},"通知は7日間有効です。ロック画面にも台番号と対戦相手の姓が表示されます。タップすると全員の氏名を確認できます。");
    const hint=h("p",{},"iPhoneでは共有メニューからホーム画面に追加し、追加したアイコンから開いてください。");
    const norm=v=>v.normalize("NFKC").replace(/\s/g,"").toLowerCase();
    function render() {
      count.textContent=draft.size+" / 20人";
      filter.textContent=only?"全員を見る":"選択中を見る";
      on.disabled=!draft.size || !supported() || Notification.permission==="denied";
      on.textContent=enabled()?"通知を更新":"通知をオンにする";
      off.textContent=expires>Date.now()?"通知を解除して保存":draft.size?"画面だけで応援":"応援を解除";
      off.disabled=!selected.size && !draft.size;
      const q=norm(search.value);
      list.replaceChildren();
      const result=all.filter(p=>(!only||draft.has(p.id)) && norm(p.name+p.team+[...p.events].join(" ")).includes(q));
      for (const p of result) {
        const chosen=draft.has(p.id);
        const btn=button(chosen?"解除":"応援",()=>{
          msg.textContent="";
          if (draft.has(p.id)) draft.delete(p.id);
          else if (draft.size>=20) {msg.textContent="最大20人まで選べます。";return;}
          else draft.add(p.id);
          const y=list.scrollTop;
          render();
          list.scrollTop=y;
          list.querySelectorAll("button")[result.indexOf(p)]?.focus({preventScroll:true});
        },chosen);
        btn.setAttribute("aria-label",p.name+(chosen?"を解除":"を応援"));
        btn.setAttribute("aria-pressed",String(chosen));
        list.append(h("div",{className:"watch-row"},h("div",{},h("b",{},p.name),h("small",{},p.team),h("small",{},[...p.events].join("、"))),btn));
      }
      if (!result.length) list.append("該当する選手がいません。選手IDがある出場者を選べます。");
    }
    async function save(push) {
      const players=[...draft];
      msg.textContent="保存中…";
      body.inert=true;
      dialog.oncancel=e=>e.preventDefault();
      dialog.querySelector("header button").disabled=true;
      try {
        const stored=await savePlayers(id,players,push);
        if (id!==tournament) return;
        renewal.textContent="";
        check.inspect();
        dialog.close();
        if (!stored) status.append("端末に応援設定を保存できませんでした。");
      } catch (e) {
        msg.textContent=e.name==="Error"?e.message:"保存できませんでした。通信と通知の許可を確認してください。";
      } finally {
        body.inert=false;
        dialog.oncancel=null;
        dialog.querySelector("header button").disabled=false;
      }
    }
    body.replaceChildren(search,h("div",{className:"watch-tools"},count,filter),list,
      h("footer",{},notice,!supported()?hint:Notification.permission==="denied"?h("p",{},"通知が拒否されています。端末の設定で許可してください。"):null,
        msg,h("div",{className:"watch-actions"},off,on)));
    render();
  }
  async function draw(dialog,body,rows,id) {
    await import("/shared/bracket-layout.js");
    await import("/viewer/bracket-board.js");
    const events=[...new Set(rows.filter(m=>m.bracket_round>0).map(m=>m.event))];
    if (!events.length) {body.textContent="公開中のトーナメント表はありません。";return;}
    const field=h("select",{className:"lv-select","aria-label":"種目",onChange:render},events.map(ev=>h("option",{value:ev},ev)));
    const graph=h("div",{className:"watch-graph"});
    const fit=button("全体を表示",()=>{
      fit.textContent=graph.classList.toggle("fit")?"拡大して見る":"全体を表示";
    });
    const jump=button("応援選手へ",()=>{
      graph.classList.remove("fit");
      fit.textContent="全体を表示";
      graph.querySelector(".lv-followed")?.scrollIntoView({block:"center",inline:"center"});
    });
    const refresh=button("更新",async()=>{
      refresh.disabled=true;
      try {rows=await matches(id);render();}
      catch {graph.textContent="更新できません。通信状態を確認してください。";}
      finally {refresh.disabled=false;}
    });
    function render() {
      const ms=rows.filter(m=>m.event===field.value && m.bracket_round>0);
      const entries=new Map();
      for (const m of ms) for (const k of ["player1","player2"]) {
        if (m[k+"_entrant_id"]) entries.set(m[k+"_entrant_id"],{no:m[k+"_bracket_number"],follow:[m[k+"_id"],m[k+"_partner_id"]].some(pid=>selected.has(pid))});
      }
      const board=window.KTTABracketBoard(field.value,ms,state?.tournament,m=>{dialog.close();LV.showMatchDetail(m);},entries);
      graph.replaceChildren(board || "この種目は組み合わせを表示できません。");
      fit.disabled=!board;
      jump.hidden=!graph.querySelector(".lv-followed");
    }
    const preferred=rows.find(m=>m.bracket_round>0 && ids(m).some(pid=>selected.has(pid)));
    if (preferred) field.value=preferred.event;
    body.replaceChildren(field,h("div",{className:"watch-tools"},fit,jump,refresh),graph);
    render();
  }
  async function open(isDraw) {
    const id=tournament;
    const body=h("div",{className:"watch-body"},"読み込み中…");
    const dialog=h("dialog",{className:"watch-panel"+(isDraw?" draw":""),"aria-labelledby":"watchTitle"},
      h("header",{},h("h2",{id:"watchTitle"},isDraw?"トーナメント表":"応援する選手"),button("閉じる",()=>dialog.close())),body);
    panel=dialog;
    document.body.append(dialog);
    dialog.onclose=()=>dialog.remove();
    dialog.showModal();
    try {
      const rows=await matches(id);
      if (dialog.open && tournament===id) await (isDraw?draw:choices)(dialog,body,rows,id);
    } catch {body.textContent="読み込めませんでした。閉じてもう一度お試しください。";}
  }
  byId("watchPlayers").onclick=()=>open(false);
  byId("watchDraw").onclick=()=>open(true);
  return {select,sync,opened:calls.opened};
})();
