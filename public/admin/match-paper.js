// 対戦票を持っていても、権限とサーバー上の現行の進出枠を照合してから結果を受け取る。
(() => {
  "use strict";
  const {h,api,toast,openModal}=TT;
  const box=(name,...children)=>h("div",{className:"mp-"+name},children);
  const btn=(label,run,extra={})=>h("button",{type:"button",className:"mp-btn",onClick:run,...extra},label);
  const action=(label,run)=>btn(label,run,{className:"mp-btn mp-action"});
  const title=text=>h("strong",{},text);
  const note=text=>h("small",{},text);
  const endpoint=tid=>"/api/tournaments/"+encodeURIComponent(tid)+"/papers";
  const link=p=>p.next ? p.next+" の"+(p.slot===1?"左":"右")+"枠" : "決勝・次戦なし";
  const origin=x=>x.source ? x.source+" 勝者" : x.seed?"スーパーシード":x.no?"原本 "+x.no+"番":"シード";
  const name=x=>(x.no ? x.no+"番　":"")+(x.name==="BYE"?"対戦なし":x.name||"勝者待ち");
  const post=async(path,data)=>{
    if (!navigator.onLine) throw Error("オフラインです。紙を保管し、接続後にもう一度照合してください。");
    const r=await api.post(path,data);
    if (!r || r.error) throw Error(r?.error||"サーバーの確認ができません");
    return r;
  };
  const scan=code=>post("/api/match-paper/scan",{code});
  const warn=e=>toast(e.message||"通信できません。対戦票を確認してください。","err");
  const randomId=()=>Array.from(crypto.getRandomValues(new Uint8Array(14)),n=>n.toString(16).padStart(2,"0")).join("");
  let prefs={},printer=null;
  function syncSwitch() {
    for (const button of document.querySelectorAll(".mp-switch")) {
      button.textContent=printer ? "自動印刷中　停止" : "自動印刷を設定";
      button.setAttribute("aria-pressed",String(!!printer));
    }
  }
  function stop() {
    const prev=printer;
    printer=null;
    syncSwitch();
    if (prev) {
      clearTimeout(prev.timer);
      post(endpoint(prev.tid)+"/printer",{device:prev.device,action:"stop"}).catch(()=>{});
    }
  }
  async function poll(device,start=false) {
    if (!printer || printer.device!==device) return;
    const {tid,mode}=printer;
    if (tid!==O.tournamentId || A.activeTab!=="operations" || !api.adminKey || !navigator.onLine) {
      stop();
      return toast("自動印刷を停止しました。未発行の対戦票を確認してください。","err");
    }
    try {
      const data=await post(endpoint(tid)+"/printer",{device,mode,action:start?"start":"next"});
      if (!printer || printer.device!==device) return;
      if (data.ticket) {
        await print(data);
        refreshLedger();
      }
      if (printer?.device===device) {
        syncSwitch();
        printer.timer=setTimeout(()=>poll(device),data.ticket?650:1500);
      }
    } catch (e) { stop(); warn(e); }
  }
  window.addEventListener("offline",stop);
  window.addEventListener("pagehide",stop);
  function setup(tid) {
    if (printer) return stop();
    const start=mode=>{
      modal.remove();
      const device=randomId();
      printer={tid,device,mode};
      poll(device,true);
    };
    const modal=openModal("本部の印刷端末にする",box("stack",
      title("プリンターのある端末で開いてください"),
      "この大会で新たに発行できる対戦票を、この端末で1枚ずつ印刷します。スマホからの結果も対象です。",
      action("勝ち上がりで両者がそろった時に印刷",()=>start("advance")),
      note("台が未定ならコート欄は手書き。1回戦は呼出時に発行します。"),
      btn("台に呼び出した時だけ印刷",()=>start("call")),
      note("同じ台で敗者が審判をする次の試合に適しています。"),
      note("A5横・等倍を選択。通常のブラウザでは印刷確認が開きます。画面を閉じると停止します。中止や紙詰まりは「再発行」で対応してください。")));
  }
  function scanner(tid) {
    const input=h("input",{type:"text",placeholder:"QRリーダーで読み取るか貼り付け",autocomplete:"off",
      spellcheck:"false",autocapitalize:"none","aria-label":"対戦票のQR"});
    const status=h("small",{role:"status"});
    let busy=false, stream=null, timer, camera;
    const stopVideo=()=>{
      clearTimeout(timer);
      stream?.getTracks().forEach(track=>track.stop());
      stream=null;
      camera?.remove();
      camera=null;
      start.disabled=false;
    };
    const submit=async(value,automatic=false)=>{
      if (busy || !modal.isConnected) return;
      const match=value.trim().match(/^(?:(?:https?:\/\/[^/\s]+)?\/admin\/?#paper=|#paper=)?([\w-]{16})$/);
      if (!match) {
        if (!automatic) status.textContent="対戦票のQRを読み取ってください。";
        return;
      }
      busy=true;
      stopVideo();
      status.textContent="対戦票を照合しています…";
      try { await read(match[1],false,tid,modal); }
      finally {
        busy=false;
        if (modal.isConnected) {
          status.textContent="大会と対戦票を確認して再度読み取ってください。";
          input.select();
        }
      }
    };
    input.addEventListener("input",()=>submit(input.value,true));
    input.addEventListener("keydown",e=>{if (e.key==="Enter") {e.preventDefault();submit(input.value);}});
    const start=btn("カメラで読み取る",async()=>{
      start.disabled=true;
      try {
        const detector=new BarcodeDetector({formats:["qr_code"]});
        stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"}},audio:false});
        if (!modal.isConnected || busy || document.hidden) return stopVideo();
        camera=h("video",{playsinline:"",muted:true,"aria-label":"対戦票のQRを映してください"});
        camera.srcObject=stream;
        status.before(camera);
        await camera.play();
        status.textContent="対戦票のQRを映してください。";
        const current=camera;
        const detect=async()=>{
          if (!current || current!==camera) return;
          try {
            const codes=await detector.detect(current);
            if (current!==camera) return;
            if (codes.length===1) await submit(codes[0].rawValue);
            else if (codes.length>1) status.textContent="対戦票は1枚ずつ映してください。";
            if (current===camera) timer=setTimeout(detect,240);
          } catch (_) {stopVideo();status.textContent="スマホの標準カメラから読み取ってください。";}
        };
        detect();
      } catch (_) {stopVideo();status.textContent="カメラを開けません。スマホの標準カメラかQRリーダーをご利用ください。";}
    });
    const modal=openModal("対戦票から結果を入力",box("stack",
      title("スマホの標準カメラでQRを読み取れます"),
      "ログイン後、該当する対戦の結果入力欄が開きます。",
      globalThis.BarcodeDetector && navigator.mediaDevices?.getUserMedia ? start : null,
      status,input,action("対戦票を照合",()=>submit(input.value)),note("読み取れない場合は「D 原本照合」で試合番号を検索し、両者を確認してください。")),null,{trapFocus:true});
    const pause=()=>{if(document.hidden) stopVideo();};
    document.addEventListener("visibilitychange",pause);
    const observer=new MutationObserver(()=>{
      if (modal.isConnected) return;
      observer.disconnect();
      document.removeEventListener("visibilitychange",pause);
      stopVideo();
    });
    observer.observe(modal.parentNode,{childList:true});
    if (!matchMedia("(pointer:coarse)").matches) input.focus();
  }
  function shortcut(tid) {
    if (printer && printer.tid!==tid) stop();
    return btn("対戦票QR",()=>scanner(tid));
  }
  async function read(code,deep,tid,modal) {
    try {
      const p=await scan(code);
      if (modal && !modal.isConnected) return;
      if (tid && p.tid!==tid) throw Error("別の大会の用紙です");
      modal?.remove();
      if (deep) await A.showTab("operations",true,p.tid);
      if (p.tid!==O.tournamentId) throw Error("大会の選択を確認してください");
      resultForm(p);
    } catch (e) {
      if (deep) {
        await A.showTab("operations",true);
        openModal("対戦票を確認してください",box("stack",title(e.message),"本部で最新の用紙と結果を確認してください。"));
      } else warn(e);
    }
  }
  function resultForm(p,correct=false) {
    let score=[null,null],required=3,kind="play",winner=0,review=false,saving=false;
    const body=box("stack"),footer=box("buttons");
    const modal=openModal((correct?"結果を訂正　":"対戦票　")+p.code,body,footer,{trapFocus:true,canDismiss:()=>!saving});
    modal.querySelector(".modal-box").classList.remove("fi");
    const selected=(label,active,run)=>btn(label,()=>{review=false;run();render();},{"aria-pressed":String(active)});
    function render() {
      const play=kind==="play",both=kind==="absent",active=correct || p.status==="on_table";
      const complete=play ? score.every(n=>n!==null) && Math.max(...score)===required && Math.min(...score)<required : both || winner>0;
      const win=play ? (score[0]>score[1]?1:2) : winner;
      const outcome=!complete?"":both?"両者棄権・勝者なし":name(p.players[win-1])+(play?" の勝ち":" の不戦勝");
      body.replaceChildren(...[box("summary",note(p.tournament+"　"+(p.table?p.table+"番台":"台未定")),title(p.event+"　"+p.round),
        p.referees?.length ? note("審判　"+p.referees.join("・")) : null,
        note((p.ticket?"原本 第"+p.revision+"版　対戦票 "+p.serial+"枚目　":"")+"進出先　"+link(p))),
        !active ? box("alert","呼び出し前です。台に呼び出した後で再度読み取ってください。") : null,
        correct ? box("alert","訂正前　"+(p.win?p.win+"番　":"")+p.score+"。次戦用紙は失効します。先の試合が進行中・終了済みなら訂正できません。") : null,
        !review && active ? box("buttons",...[["5ゲーム制",3],["3ゲーム制",2]].map(([label,n])=>selected(label,play&&required===n,()=>{kind="play";required=n;score=[null,null];})),
          selected("不戦勝",kind==="wo",()=>{kind="wo";winner=0;}),selected("両者棄権",both,()=>{kind="absent";winner=0;})) : null,
        p.players.map((x,i)=>box("player",note((i?"右":"左")+"　"+origin(x)),title(name(x)),note(x.team),
          !review && active && !both ? play ? box("buttons",[0,1,2,3].slice(0,required+1).map(n=>selected(String(n),score[i]===n,()=>{score[i]=n;}))) :
            selected("こちらが不戦勝",winner===i+1,()=>winner=i+1) : null)),
        complete && active ? box("outcome",title((play?score.join(" − ")+"　":"")+outcome),review?note("紙の番号・勝者・ゲーム数と一致していますか。"):null) :
          active ? note(play?"左右の選手が取ったゲーム数を選択してください。"+required+"ゲーム先取です。":"勝ち進む側を選んでください。") : null].flat().filter(Boolean));
      footer.replaceChildren();
      if (!active) return;
      if (review) footer.append(btn("入力に戻る",()=>{review=false;render();}));
      const go=action(review?(correct?"訂正を確定":"この結果で確定"):"登録内容を確認",async()=>{
        if (saving) return;
        if (!review) {review=true;render();return;}
        saving=true;
        footer.querySelectorAll("button").forEach(b=>b.disabled=true);
        const data={if_match:p.token,op_id:randomId(),winner_sets:play?required:0,loser_sets:play?Math.min(...score):0,
          ...(p.ticket?{paper:p.ticket,required}:{}),...(both?{both_absent:true}:{winner_slot:win,walkover:!play})};
        try {
          const r=await post("/api/matches/"+p.id+(correct?"/correct":"/finish"),data);
          if (r.id!==p.id) throw Error("保存結果を確認できませんでした。原本照合をご確認ください。");
          modal.remove();
          await O.reload();
          await afterResult(p,r);
        } catch (e) {saving=false;render();body.prepend(box("alert",e.message));}
      });
      go.disabled=!complete;
      footer.append(go);
    }
    render();
  }
  async function afterResult(p,r) {
    const data=p.nextId && await api.get(endpoint(p.tid)+"?match="+encodeURIComponent(p.nextId)).catch(()=>null);
    const next=data && data.id===p.nextId ? data : null;
    const desk=O.state?.tournament?.id===p.tid ? O.state : null;
    const pending=next && desk?.callable.find(m=>m.id===next.id && m.op_token===next.token);
    const wait=pending?.blocks.find(b=>b.type!=="priority");
    const full=desk && !desk.tables.some(t=>!t.match);
    const actions=box("stack",title(r.winner_name ? "勝者　"+r.winner_name : "両者棄権"),
      !p.nextId?"決勝の結果を記録しました。":!next?"登録済みです。D 原本照合で次戦を確認してください。":
       [note("次戦　"+link(p)),title(next.players.map(name).join(" 対 ")),next.issues.length?box("alert",next.issues.join("　")):
        next.status==="completed"?"対戦なしで進出しました。":next.waiting?"もう一方の結果を待っています。":
        next.status==="on_table" ? note(next.table+"番台に呼出済みです。") :
        wait ? box("alert","呼出待ち　"+wait.player_name+"　"+wait.label) :
        full ? note("現在は満台です。空き台ができたら呼び出してください。") :
        next.status==="pending" ? action("次の対戦を呼ぶ",()=>{
          modal.remove();
          O.openCallFlow({match:{id:next.id,event:p.event,op_token:next.token}});
        }) : null,
        next.waiting || next.issues.length || next.status==="completed" || wait ? null :
        next.serial?"対戦票を発行済みです。":next.queued?"本部端末の印刷設定に従って発行します。":action("次の対戦票を印刷",()=>issue(p.tid,next,modal))]);
    const modal=openModal("結果を登録しました",actions,btn("閉じる",()=>modal.remove()));
  }
  async function issue(tid,row,modal) {
    if (row.serial && !confirm("現在の対戦票は失効します。回収して再発行しますか？")) return;
    try {
      const data=await post(endpoint(tid)+"/issue",{id:row.id,token:row.token,replace:row.serial});
      modal?.remove();
      await print(data);
    } catch (e) {warn(e);}
    finally {refreshLedger();}
  }
  function button(m) {
    if (!m.bracket_round || A.entryOnly) return null;
    return btn("審判用の対戦票を印刷",async()=>{
      try {
        const data=await api.get(endpoint(m.tournament_id));
        const row=data.find(x=>x.event===m.event)?.rows.find(x=>x.id===m.id);
        if (!row || m.op_token && m.op_token!==row.token) throw Error("最新の試合を確認してください");
        await issue(m.tournament_id,row);
      } catch(e){warn(e);}
    });
  }
  function refreshLedger() {document.querySelector(".mp-ledger")?.dispatchEvent(new Event("refresh"));}

  function ledger(state,handlers) {
    const {id:tid,name:tournament}=state.tournament;
    if (prefs.id!==tid) prefs={id:tid,q:"",event:"",filter:"all"};
    const root=box("ledger"),output=box("rows"),events=box("events"),summary=box("summary");
    let list=[],request=0;
    const input=h("input",{type:"search","aria-label":"試合番号・原本番号・氏名で検索",placeholder:"試合番号・原本番号・氏名",value:prefs.q,
      onInput:()=>{prefs.q=input.value;draw();}});
    // 紙の原本番号を2つ指定したときは左右まで合う試合だけを表示する。
    const left=h("input",{type:"text",placeholder:"左の番号","aria-label":"原本の左の番号"});
    const right=h("input",{type:"text",placeholder:"右の番号","aria-label":"原本の右の番号"});
    for (const [key,field] of [["left",left],["right",right]]) {
      field.value=prefs[key]||"";
      field.addEventListener("input",()=>{prefs[key]=field.value;draw();});
    }
    const clearSearch=()=>{
      prefs.left=left.value=prefs.right=right.value=prefs.q=input.value="";
      prefs.filter=filter.value="all";
      draw();
    };
    const filter=h("select",{"aria-label":"照合の状態",onChange:()=>{prefs.filter=filter.value;draw();}},
      [["all","全試合"],["error","不一致"],["print","未発行"],["on_table","試合中"],["waiting","勝者待ち"],["completed","確定"]].map(([v,label])=>h("option",{value:v},label)));
    filter.value=prefs.filter;
    const auto=btn(printer?"自動印刷中　停止":"自動印刷を設定",()=>setup(tid),{className:"mp-btn mp-switch","aria-pressed":String(!!printer)});
    root.append(box("tools",h("h2",{},"原本照合と対戦票"),auto,btn("再照合",load)),events,summary,box("tools",input,box("lookup",left,"対",right,btn("解除",clearSearch)),filter),output);
    async function load() {
      const n=++request;
      try {
        const value=await api.get(endpoint(tid));
        if (n!==request || tid!==O.tournamentId) return;
        if (!Array.isArray(value)) throw Error(value?.error||"照合できませんでした");
        list=value;
        draw();
      } catch(e) {output.replaceChildren(box("alert",e.message));}
    }
    function jump(id) {
      clearSearch();
      const dest=Array.from(output.children).find(x=>x.dataset.mid===id);
      dest?.focus();
      dest?.scrollIntoView({block:"center"});
    }
    function draw() {
      const ev=list.find(x=>x.event===prefs.event)||list[0];
      if (!ev) {summary.replaceChildren("個人戦のトーナメントがありません。");return;}
      prefs.event=ev.event;
      events.replaceChildren(...list.map(x=>btn([TT.courtBoard.eventText(x.event),note((x.errors || x.problems.length?"不一致　":x.revision?"固定済　":"未固定　")+x.finished+" / "+x.rows.length)],
        ()=>{prefs.event=x.event;clearSearch();},{"aria-pressed":String(x===ev)})));
      const count=box("buttons",title("全 "+ev.rows.length+"試合"),h("span",{},"確定 "+ev.finished),h("span",{},"試合中 "+ev.playing),h("span",{},"勝者待ち "+ev.waiting),
        btn("不一致 "+ev.errors,()=>{prefs.filter=filter.value="error";draw();},{"aria-pressed":String(prefs.filter==="error")}));
      const pin=action(ev.revised?"紙を再照合して新版を固定":"紙と照合して原本を固定",async()=>{
        if (!confirm(tournament+"\n"+ev.event+"　"+ev.entries+"枠・"+ev.rows.length+"試合\n紙の原本と出場番号・氏名・シード・進出先はすべて一致していますか？\n固定後は組合せの編集をロックします。")) return;
        try {
          await post(endpoint(tid)+"/approve",{event:ev.event,digest:ev.digest,revision:ev.revision,recheck:ev.revised});
          toast("原本を固定しました。対戦票を発行できます。","ok");
          await load();
        } catch(e){warn(e);await load();}
      });
      summary.replaceChildren(count,box("tools",note(ev.entries+"枠の経路を検査　"+(ev.revision?"原本 第"+ev.revision+"版　"+ev.digest.slice(0,8):
        "未固定です。紙の番号・氏名・シードと各進出先を照合してください。")),
        (ev.ready && !ev.revision) || ev.revised ? pin : null,ev.problems.map(text=>box("alert",text))));
      const q=prefs.q.trim().normalize("NFKC").toLowerCase().replace(/\s/g,"");
      const rows=ev.rows.filter(m=>{
        if ([left,right].some((f,i)=>f.value.trim() && f.value.normalize("NFKC").trim()!==String(m.players[i].no||""))) return false;
        if (q && ![m.code,m.round,m.block,...m.players.flatMap(x=>[x.name,x.team,x.source,x.no])].join(" ").normalize("NFKC").toLowerCase().replace(/\s/g,"").includes(q)) return false;
        return prefs.filter==="all" || (prefs.filter==="error" && m.issues.length) ||
          (prefs.filter==="print" && !m.serial && !m.automatic && ["pending","on_table"].includes(m.status)) || m.status===prefs.filter;
      });
      function item(m) {
        const live=m.status==="on_table",done=m.status==="completed",bad=!!m.issues.length;
        const status=bad?"不一致":done?"確定":live?m.table+"番台":m.waiting?"勝者待ち":m.automatic?"対戦なし":"呼出前";
        const available=ev.revision && !ev.problems.length && !bad && !m.automatic && !m.waiting;
        const current=[...state.on_table,...state.callable].find(x=>x.id===m.id);
        const actions=box("buttons");
        if (available && !done && !current?.pending) actions.append(btn(m.serial?"再発行":m.queued?"発行待ち":"対戦票を印刷",()=>issue(tid,m)));
        if (available && done) actions.append(btn("結果訂正",()=>resultForm({...m,tid,tournament,event:ev.event},true)));
        if (!bad && current && !done && !m.automatic) {
          if (live) actions.append(action("結果入力",()=>available && !current.pending ? resultForm({...m,tid,tournament,event:ev.event}) : handlers.open(current)));
          else actions.append(btn("呼び出す",()=>handlers.call(current)));
        }
        const row=box("row",
          box("round",title((m.block?m.block+"　":"")+m.round),note(m.code),h("span",{"data-kind":bad?"error":m.status},status)),
          ...m.players.map((x,i)=>box("side",x.from?btn(origin(x),()=>jump(x.from),{className:"mp-jump"}):note(origin(x)),
            title(name(x)),note(x.team),x.expected && x.expected!==x.no?box("alert","原本の進出者　"+x.expected+"番"):null)),
          box("next",m.next?btn(link(m),()=>jump(m.nextId),{className:"mp-jump"}):note(link(m)),
            title(done?(m.win?m.win+"番　":"")+m.score:m.serial?"発行済 "+m.serial+"枚目":""),
            m.issues.map(x=>box("alert",x))),actions);
        row.dataset.mid=m.id;row.tabIndex=-1;
        return row;
      }
      output.replaceChildren(...(rows.length?rows.map(item):[note(left.value || right.value?"左右の原本番号に一致する対戦がありません。種目・左右・進出元を確認してください。":"該当する試合はありません。")]));
    }
    root.addEventListener("refresh",load);
    load();
    return root;
  }
  // Excel の印刷範囲と同じ A5 横。黒枠の上段右に余白込みのQRを置く。
  const sheetStyle=`
    @page{size:A5 landscape;margin:0}
    *{box-sizing:border-box}
    html,body{width:210mm;margin:0;padding:0;color:#000;background:#fff;font-family:"Hiragino Kaku Gothic ProN","Yu Gothic",sans-serif}
    body{height:147mm;display:grid;place-items:center}
    article{border:0.65mm solid #000;width:185mm;height:128mm;display:grid;grid-template-rows:27mm 16mm 61mm 1fr;break-inside:avoid}
    header{display:grid;grid-template-columns:1fr 28mm;padding-left:4mm;text-align:center;align-items:center}
    header strong{font-size:19pt;line-height:1.2;display:block}
    header div{font-size:11pt;line-height:1.45}
    header img{width:26mm;height:26mm;display:block}
    section{display:grid;grid-template-columns:42% 31% 27%;border-block:.5mm solid;text-align:center;font-size:15pt;font-weight:bold}
    section>div{display:grid;place-content:center;line-height:1.2}
    section>div+div{border-left:.35mm solid}
    small{display:block;font-size:9pt;font-weight:500;line-height:1.4}
    main{display:grid;grid-template-columns:1fr 46mm 1fr;align-items:center;text-align:center}
    main>div{min-width:0}
    .no{font-size:16pt;font-weight:700;line-height:1.4}
    .person{font-size:21pt;font-weight:bold;line-height:1.25;white-space:nowrap;display:block}
    .person,.team{width:62mm;margin:auto}
    .team{font-size:10pt;white-space:nowrap}
    .space{height:3mm}
    .other{margin:1.2mm 0;line-height:1.2;font-size:8.5pt}
    .score{display:grid;grid-template-columns:1fr 8mm 1fr;align-items:center;font-size:14pt;font-weight:bold;margin:5mm 0 2mm}
    .score b{height:15mm;border-bottom:.4mm solid;display:block}
    footer{border-top:.35mm solid;display:grid;align-content:center;padding-left:5mm;line-height:1.43;font-size:10pt}
    .fit{white-space:nowrap;display:block}
  `;
  async function printCalled(code,tid,id,table) {
    const data=await post("/api/match-paper/scan",{code,print:true});
    if (tid!==O.tournamentId || data.tid!==tid || data.id!==id || data.table!==table ||
        data.court!==table || data.status!=="on_table" || !data.qr) throw Error("台と対戦を再確認してください。");
    await print(data);
  }
  async function print(p) {
    const frame=h("iframe",{title:"審判用対戦票　"+p.code,className:"mp-sheet"});
    document.body.appendChild(frame);
    const page=frame.contentDocument,win=frame.contentWindow;
    page.head.append(h("style",{},sheetStyle),h("title",{},"対戦票 "+p.code));
    const fit=text=>h("span",{className:"fit"},text);
    const qr=h("img",{alt:"本部で結果を入力",src:p.qr});
    const participant=x=>box("print",
      box("no",note(x.source|| (x.seed?"スーパーシード":"原本番号")),"No. "+x.no),
      x.people.map(y=>[h("div",{className:"person"},y.name),h("div",{className:"team"},y.team),
        h("div",{className:"other"},y.other.map(z=>z.event.replace(/男子|女子/g,"").replace("シングルス","単").replace("ダブルス","複")+" "+z.no+"番").join("　"))]));
    const sheet=h("article",{},h("header",{},h("div",{},title(fit(p.tournament)),fit([p.date,p.venue].filter(Boolean).join("　")),
      note(p.code+"　原本 第"+p.revision+"版　対戦票 "+p.serial+"枚目　／　結果入力用QR")),qr),
      h("section",{},box("event",note("種目"),fit(p.event)),box("stage",fit(p.round),note("第"+p.position+"試合")),
        box("court",note("コート番号"),p.court?String(p.court):"　　　　　")),
      h("main",{},participant(p.players[0]),box("result",note("ゲーム数"),h("div",{className:"score"},h("b"),"対",h("b")),
        note("結果はゲーム数のみ記入"),note("棄権は明記してください"),h("div",{className:"space"}),note(p.next?"勝者の進出先":"決勝"),p.next?note(link(p)):null),participant(p.players[1])),
      h("footer",{},title(fit("審判　"+(p.referees?.join("・") || "＿＿＿＿＿＿＿＿＿＿＿＿"))),
        h("div",{},"審判は結果を記入し、両者で確認してください。勝者はこの用紙を本部へ。"),
        h("div",{},p.sameCourtReferee ? "敗者は同じ台の次戦の審判です。ダブルスは2人とも台に残ってください。" :
          "次の試合の審判は本部の指示に従ってください。")));
    page.body.append(sheet);
    try {
      await qr.decode();
      await page.fonts.ready;
      for (const node of sheet.querySelectorAll(".fit,.person,.team")) {
        const bound=node.closest("footer") ? 172 : node.closest("header") ? 150 : node.closest("section") ? (node.closest(".mp-event")?74:54) : 62;
        node.style.width=bound+"mm";
        let size=parseFloat(win.getComputedStyle(node).fontSize);
        while (node.scrollWidth>node.clientWidth+1 && size>11) node.style.fontSize=(size-=0.5)+"px";
        if (node.scrollWidth>node.clientWidth+1) throw Error("用紙に収まらない文字があります。原本を確認してください");
      }
      if (sheet.scrollHeight>sheet.clientHeight+1 || sheet.scrollWidth>sheet.clientWidth+1 ||
         [...sheet.querySelectorAll("main>div")].some(x=>x.offsetHeight>sheet.querySelector("main").offsetHeight))
        throw Error("対戦者欄が用紙を超えました。表記を確認してください");
      const current=await scan(p.ticket);
      if (current.id!==p.id || current.token!==p.token || p.tid!==O.tournamentId || (p.court && p.court!==current.table)) throw Error("対戦が更新されました。再照合してください");
      win.addEventListener("afterprint",()=>setTimeout(()=>frame.remove(),500),{once:true});
      win.focus();
      win.print();
      setTimeout(()=>frame.remove(),180000);
    } catch(e) {frame.remove();throw e;}
  }
  TT.matchPaper={ledger,shortcut,button,read,stop,printCalled};
})();
