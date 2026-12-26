// 台管理と対戦票の操作。原本照合の表示、票の印刷、QRからの結果入力を進行画面につなぐ。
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
    const r=await api.post(path,data).catch(()=>{throw Object.assign(Error("応答が届きません。用紙を保管し、接続後にもう一度確認してください。"),{retry:true});});
    if (!r || r.error) throw Object.assign(Error(r?.error||"サーバーの確認ができません"),{recheck:!!r?.recheck});
    return r;
  };
  const scan=code=>post("/api/match-paper/scan",{code});
  const warn=e=>toast(e.message||"通信できません。対戦票を確認してください。","err");
  const randomId=()=>Array.from(crypto.getRandomValues(new Uint8Array(14)),n=>n.toString(16).padStart(2,"0")).join("");
  // 起動用のURLは案内を切り替えるだけ。印刷先と確認省略はChromeの起動方法で決まる。
  const printCheck="ktta.deskPrintTest";
  function testedHere() {
    try {
      const age=Date.now()-Number(sessionStorage.getItem(printCheck));
      return age>=0 && age<12*3600*1000;
    } catch {return false;}
  }
  function downloads() {
    const get=(os,label)=>h("a",{className:"mp-btn",href:"/api/public/match-paper/"+os+".zip",download:""},label+"用 ZIP");
    return h("details",{className:"mp-launch"},
      h("summary",{},"本部PCで印刷確認を省く"),
      box("stack",note("本部のプリンターを既定にして、用紙をA5に設定します。Google Chrome が必要です。"),
        box("buttons",get("mac","Mac"),get("windows","Windows")),
        note("ZIPを展開し、Macは「KTTA-Print.command」、Windowsは「KTTA-Print.cmd」を開きます。専用の窓でテスト票を確認後、ログインして自動印刷を設定してください。"),
        note("専用のChromeでは他の印刷も確認なしで実行されます。大会以外には使用せず、終了時はログアウトして専用のChromeを終了してください。")));
  }
  const testLink=()=>h("a",{className:"mp-btn",href:"/admin/#operations/paper/test",target:"_blank",rel:"noopener"},"印刷・読取テスト");
  // 比較に使う前回分は、この画面を開いている間だけメモリに保持する。
  let previous=null,deskSeq=0;
  async function loadDesk(id,after) {
    const cache=previous?.id===id ? previous:null,seq=++deskSeq;
    const reply=await api.get("/api/tournaments/"+encodeURIComponent(id)+"/operations?view=desk"+(cache?"&since="+encodeURIComponent(cache.stamp):"")+
      (after?"&after="+encodeURIComponent(after):""));
    if (!reply?.data) return reply;
    const {base,stamp,data}=reply;
    if (base && cache?.stamp!==base) throw Error("大会を再読み込みしてください");
    const snapshot={id,stamp};
    for (const key of ["on_table","callable","recent_finished","player_progress"]) {
      data[key]=data[key].map(v=>typeof v==="number"?cache[key][v]:v);
      snapshot[key]=data[key].slice();
    }
    for (const t of data.tables) if (typeof t.match==="number") t.match=data.on_table[t.match];
    if (seq===deskSeq) previous=snapshot;
    return after?{state:data,handoff:reply.handoff}:data;
  }
  const ruleLabel=n=>n?(n*2-1)+"ゲーム制（"+n+"先取）":"先取数を選択";
  function scoreGrid(required,players,choose,extra,roster) {
    const grid=box("scores",players);
    grid.setAttribute("role","group");
    grid.setAttribute("aria-label","左と右のゲーム数");
    for (let lost=0;lost<required;lost++) {
      for (const [a,b] of [[required,lost],[lost,required]]) {
        const winner=roster ? name(roster[a>b?0:1]) : (a>b?"左":"右");
        grid.append(btn(a+" − "+b,()=>choose(a,b),{"data-score":a+"-"+b,"aria-label":winner+"の勝ち　左 "+a+" 対 右 "+b}));
      }
    }
    if (extra) grid.append(...extra);
    return grid;
  }
  // 選手がQRを読んだときの報告画面。報告に必要な台・左右の枠・ゲーム数を使う。
  async function guest(gate,code) {
    const test=code==="test";
    const preparing=test && new URLSearchParams(location.search).get("printDesk")==="1";
    if (preparing) {
      try {sessionStorage.removeItem(printCheck);} catch {}
    }
    document.title="大会進行｜"+(test?"対戦票テスト":"選手からの結果報告");
    gate.classList.add("mp-report");
    const head=h("h1",{},"大会進行　"+(test?"対戦票テスト":"選手報告"));
    const content=box("stack");
    const login=btn("本部としてログイン",()=>A.openLogin());
    gate.replaceChildren(head,content);
    if (!test && !api.adminKey) gate.append(login);
    const path="/api/public/match-paper/";
    const connection=h("small",{role:"status"});
    function network() {
      connection.textContent=navigator.onLine?"":"通信が切れています。画面を閉じず、再接続後に送信してください。";
    }
    window.addEventListener("online",network);
    window.addEventListener("offline",network);
    network();
    let p;
    content.append(note("対戦票を照合しています…"));
    try {
      p=await post(path+(test?"test":"open"),test?{}:{code});
      if (p.pending) {
        content.replaceChildren(title("本部の承認待ちです"),note("再送は不要です。対戦票を本部にお渡しください。"));
        return;
      }
      if (!p.table || p.numbers?.length!==2 || (!test && !p.version)) throw Error("対戦票を照合できませんでした。");
    } catch (e) {
      content.replaceChildren(box("alert",A.entryOnly&&!test?"現在は申込集計モードです。対戦票を本部にお渡しください。":e.message),
        btn("再度確認する",()=>location.reload()));
      return;
    }
    if (preparing) {
      head.textContent="本部PCの印刷テスト";
      const info=h("div",{role:"status"});
      const proceed=action("用紙を確認して大会運営へ",()=>{
        try {sessionStorage.setItem(printCheck,String(Date.now()));} catch {}
        location.replace("/admin/#operations");
      });
      proceed.hidden=true;
      const run=action("テスト票を1枚印刷",async()=>{
        run.disabled=true;
        proceed.hidden=true;
        info.textContent="プリンターに送信中です。";
        try {
          await print(testPaper(p),null,true);
          info.textContent="印刷確認が出ず、指定したプリンターから12番台の票が1枚出たことを確認してください。";
          proceed.hidden=false;
          proceed.focus();
        } catch(e) {info.textContent=e.message;}
        finally {run.disabled=false;}
      });
      content.replaceChildren(title("既定のプリンターにA5用紙をセットしてください。"),
        note("専用のChromeは印刷確認を省きます。大会以外のページは開かないでください。"),
        run,info,proceed,note("紙が出ない場合は印刷待ちと既定のプリンターを確認してください。確認画面が出る場合は専用の起動ファイルから開き直してください。"),
        note("この後、管理画面の「大会運営」で大会を選び、「D 原本照合」で自動印刷を開始します。"));
      return;
    }
    const scores=[null,null];
    let required=p.required||3,sending=false,attempt=null;
    const heading=box("summary",title(p.table+"番台"),note(test?"練習用です。送信しても大会には記録されません。":"左右の番号を用紙と照合してください。本部の承認で確定します。"));
    const inputs=box("stack"),result=h("div",{role:"status"}),controls=box("stack"),error=h("div",{role:"alert"});
    const send=action(test?"テスト送信":"本部に報告する",async()=>{
      if (sending) return;
      sending=true;
      controls.inert=true;
      send.disabled=true;
      send.textContent="送信中…";
      error.textContent="";
      // 応答だけを失ったときは同じ受付番号で照会する。別内容への書換えはしない。
      attempt ||= {required,left:scores[0],right:scores[1],...(test?{submit:true}:{code,version:p.version,op_id:randomId()})};
      try {
        const reply=await post(path+(test?"test":"report"),attempt);
        if (reply.ok!==true || (test?!reply.test:!reply.pending)) throw Error("受付を確認できませんでした。");
        content.replaceChildren(heading,result,title(test?"テスト送信に成功しました":"本部に報告しました"),
          note(test?"大会記録と台配置は変わりません。":"承認待ちです。対戦票を本部にお渡しください。"),
          ...(test?[btn("もう一度テスト",()=>location.reload())]:[]));
      } catch (e) {
        error.textContent=navigator.onLine?e.message:"";
        if (e.recheck) controls.replaceChildren(btn("受付状況を確認する",()=>location.reload()));
        else send.textContent="同じ内容で再送する";
      } finally {sending=false;send.disabled=false;controls.inert=false;}
    });
    const back=btn("入力に戻る",()=>review(false));
    function review(check) {
      if (sending) return;
      inputs.hidden=check;
      if (check) {
        controls.replaceChildren(send,back);
        result.className="mp-outcome";
        const side=scores[0]>scores[1]?0:1;
        result.textContent="左 "+p.numbers[0]+"番　"+scores.join(" − ")+"　右 "+p.numbers[1]+"番　／　"+p.numbers[side]+"番の勝ち";
        send.focus();
      } else {
        controls.replaceChildren();
        update();
      }
    }
    function update() {
      attempt=null;
      error.textContent="";
      result.className="mp-hint";
      result.textContent="紙と同じ向きでゲーム数を選んでください。";
      const modes=[3,2].map(n=>btn((n*2-1)+"ゲーム制",()=>{required=n;update();},{"aria-pressed":String(required===n)}));
      const labels=p.numbers.map((no,i)=>box("player",title((i?"右　":"左　")+no+"番"),note("こちらの勝ち")));
      inputs.replaceChildren(p.required?title(ruleLabel(required)):box("buttons",modes),
        scoreGrid(required,labels,(a,b)=>{scores[0]=a;scores[1]=b;review(true);}));
    }
    content.replaceChildren(heading,inputs,result,connection,error,controls,
      note(test?"紙に印刷してスマホの標準カメラで読み取り、表示されたリンクを開いてください。":"棄権や用紙との相違は本部にお知らせください。"));
    if (test) {
      const sample=btn("テスト対戦票を印刷（A5横）",async()=>{
        sample.disabled=true;
        try {
          await print(testPaper(p));
        } catch(e) {error.textContent=e.message;} finally {sample.disabled=false;}
      });
      content.append(sample,downloads());
    }
    update();
  }
  function testPaper(p) {
    return {...p,tournament:"大会進行　印刷・読取テスト",code:"練習用",revision:1,serial:1,court:p.table,
      round:"1回戦",position:1,event:"男子シングルス",next:"練習用 第2試合",slot:1,
      players:p.numbers.map((no,i)=>({no,people:[{name:i?"練習選手 乙":"練習選手 甲",team:"テスト用",other:[]}]}))};
  }
  let prefs={},printer=null;
  // 確認済みの本部窓が見える間だけスリープ抑止を依頼する。OS設定は変更しない。
  async function keepAwake(job) {
    if(!job?.checked || job.locking || (job.lock && !job.lock.released) || document.hidden || !navigator.wakeLock) return;
    job.locking=true;
    try {
      const lock=await navigator.wakeLock.request("screen");
      if(printer===job && !document.hidden) job.lock=lock;
      else await lock.release();
    } catch { /* 省電力モードでは画面の再表示時に再試行する。 */ }
    finally {job.locking=false;}
  }
  function syncSwitch() {
    for (const button of document.querySelectorAll(".mp-switch")) {
      button.textContent=printer ? printer.paused?"印刷再接続中　停止":"自動印刷中　停止" : "自動印刷を設定";
      button.setAttribute("aria-pressed",String(!!printer));
    }
  }
  function stop() {
    previous=null;deskSeq++;
    const prev=printer;
    printer=null;
    syncSwitch();
    if (prev) {
      clearTimeout(prev.timer);
      prev.lock?.release().catch(()=>{});
      post(endpoint(prev.tid)+"/printer",{device:prev.device,action:"stop"}).catch(()=>{});
    }
  }
  function pausePrinter() {
    if (!printer) return;
    clearTimeout(printer.timer);
    printer.paused=true;
    syncSwitch();
  }
  // 自動印刷の端末で印刷待ちの対戦票を確認し、処理状況を本部側へ返す。
  async function poll(device,start=false) {
    const job=printer;
    if (!job || job.device!==device || job.busy) return;
    const {tid,mode}=job;
    clearTimeout(job.timer);
    if (tid!==O.tournamentId || A.activeTab!=="operations" || !api.adminKey) return stop();
    if (!navigator.onLine) return pausePrinter();
    job.busy=true;
    try {
      // ロック・最小化中は印刷端末の予約だけを更新し、サーバーの発行待ちには触れない。
      const hold=job.checked && document.hidden;
      const data=await post(endpoint(tid)+"/printer",{device,mode,action:start||hold?"start":"next"});
      if (printer!==job) return;
      if (!data.ticket && data.ok!==true) throw Error("印刷端末を確認してください。");
      const resumed=job.paused;
      job.paused=false;
      syncSwitch();
      if (data.ticket) await print(data,job);
      if (resumed || data.ticket) refreshLedger();
      if (start) keepAwake(job);
      if (printer===job) job.timer=setTimeout(()=>poll(device,job.paused),hold && document.hidden?8000:start||hold?50:data.ticket?650:1500);
    } catch (e) {
      if (printer!==job) return;
      if (!navigator.onLine || e.retry) {
        pausePrinter();
        if (navigator.onLine) job.timer=setTimeout(()=>poll(device,true),3000);
      } else {stop();warn(e);refreshLedger();}
    } finally {job.busy=false;}
  }
  window.addEventListener("offline",pausePrinter);
  window.addEventListener("online",()=>{if (printer?.paused) poll(printer.device,true);});
  document.addEventListener("visibilitychange",()=>{
    if (!document.hidden && printer?.checked) {
      keepAwake(printer);
      poll(printer.device,true);
    }
  });
  window.addEventListener("pagehide",stop);
  function setup(tid) {
    if (printer) return stop();
    const start=mode=>{
      modal.remove();
      const device=randomId();
      printer={tid,device,mode,checked:testedHere()};
      poll(device,true);
    };
    const modal=openModal("本部の印刷端末にする",box("stack",
      title(testedHere()?"この窓でテスト票を確認済み":"プリンターのある端末で開いてください"),
      testedHere()?note("A5横。自動印刷中は画面の消灯を抑えます。本部の画面を開いたままにしてください。最小化中は印刷待ちになります。"):downloads(),
      "この大会で新たに発行できる対戦票を、この端末で1枚ずつ印刷します。スマホからの結果も対象です。",
      action("台に呼び出した時だけ印刷",()=>start("call")),
      note("推奨　台と審判を割り当ててから印刷します。"),
      btn("勝ち上がりで両者がそろった時に印刷",()=>start("advance")),
      note("台が未定ならコート欄は手書き。1回戦は呼出時に発行します。"),
      note("通信復帰時は印刷待ちから再開します。出力未確認の票は紙を確認してください。"),
      note("通常のブラウザでは印刷確認が開きます。A5横・等倍を選択してください。画面を閉じると自動印刷は停止します。")));
  }
  function scanner(tid,summary=null) {
    const input=h("input",{type:"text",placeholder:"QRリーダーで読み取るか貼り付け",autocomplete:"off",
      spellcheck:"false",autocapitalize:"none","aria-label":"対戦票のQR"});
    const status=h("small",{role:"status"});
    let busy=false, calling=false, stream=null, timer, camera;
    const stopVideo=()=>{
      clearTimeout(timer);
      stream?.getTracks().forEach(track=>track.stop());
      stream=null;
      camera?.remove();
      camera=null;
      start.disabled=false;
    };
    const submit=async(value,automatic=false)=>{
      if (busy || calling || !modal.isConnected) return;
      const match=value.trim().match(/^(?:(?:(?:https?:\/\/[^/\s]+)?\/admin\/?)?#(?:operations\/paper\/|paper=))?([\w-]{16}|test)$/);
      if (!match) {
        if (!automatic) status.textContent="対戦票のQRを読み取ってください。";
        return;
      }
      busy=true;
      stopVideo();
      if (match[1]==="test") {location.assign("/admin/#operations/paper/test");return;}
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
    const scanBox=box("stack",summary?title("次の対戦票を読み取る"):testLink(),input,
      box("buttons",action("対戦票を照合",()=>submit(input.value)),globalThis.BarcodeDetector && navigator.mediaDevices?.getUserMedia ? start : null),
      status,note("読み取れない場合は「D 原本照合」で試合番号を検索してください。"));
    const modal=openModal(summary?"結果を登録しました":"対戦票から結果を入力",box("stack",
      summary||note("スマホの標準カメラでQRを読み取れます。本部は結果入力、選手は受付中の大会で結果報告が開きます。"),scanBox),
      summary?btn("閉じる",()=>{if (!calling) modal.remove();}):null,{trapFocus:true,canDismiss:()=>!calling});
    modal.classList.add("od-result");
    modal.querySelector(".modal-box").classList.remove("fi");
    const pause=()=>{if(document.hidden) stopVideo();};
    document.addEventListener("visibilitychange",pause);
    const observer=new MutationObserver(()=>{
      if (modal.isConnected) return;
      observer.disconnect();
      document.removeEventListener("visibilitychange",pause);
      stopVideo();
    });
    observer.observe(modal.parentNode,{childList:true});
    const focus=()=>{if (!matchMedia("(pointer:coarse)").matches) input.focus({preventScroll:true});};
    focus();
    return {modal,focus,lock(active) {
      if (active && (calling || busy)) return false;
      calling=active;
      if (active) stopVideo();
      scanBox.inert=active;
      return true;
    }};
  }
  function shortcut(tid) {
    if (printer && printer.tid!==tid) stop();
    return btn("対戦票QR",()=>scanner(tid));
  }
  let readRequest=0;
  async function read(code,deep,tid,modal) {
    const request=++readRequest;
    try {
      const p=await scan(code);
      if (request!==readRequest || (deep && A.paperCode()!==code)) return;
      if (modal && !modal.isConnected) return;
      if (tid && p.tid!==tid) throw Error("別の大会の用紙です");
      modal?.remove();
      if (deep) {
        if (A.activeTab!=="operations" || O.tournamentId!==p.tid || !O._selection) await A.showTab("operations",true,p.tid);
        if (request!==readRequest || A.activeTab!=="operations" || A.paperCode()!==code) return;
        if (O.tournamentId===p.tid) history.replaceState(null,"","#operations/"+encodeURIComponent(p.tid));
      }
      if (p.tid!==O.tournamentId) throw Error("大会の選択を確認してください");
      // 自動更新と競合する一覧の再取得を挟まない。確定時にサーバーが同じ版か再検証する。
      if (p.pending) return O.openApproveResult(p);
      resultForm(p);
    } catch (e) {
      if (request!==readRequest) return;
      if (deep) {
        A.activeTab="operations";
        const retry=openModal("大会進行　対戦票の確認",box("stack",title(e.message),"本部で最新の用紙と結果を確認してください。",
          btn("再度照合する",()=>{retry.remove();history.replaceState(null,"","#operations/paper/"+code);A.handleHash();}),
          btn("大会進行を開く",()=>{retry.remove();location.hash="#operations";})));
      } else warn(e);
    }
  }
  async function quickResult(m) {
    const tid=O.tournamentId;
    if (!m.bracket_round || A.entryOnly) return O.openResultInput(m);
    const request=++readRequest;
    try {
      const p=await api.get(endpoint(tid)+"?match="+encodeURIComponent(m.id));
      if (request!==readRequest || O.tournamentId!==tid || A.activeTab!=="operations") return;
      if (!p?.id) return O.openResultInput(m);
      if (p.id!==m.id || p.token!==m.op_token || p.status!=="on_table") throw Error("台配置が変わりました。最新の試合を選んでください。");
      resultForm({...p,tid,tournament:O.state.tournament.name,event:m.event,referees:[m.referee_name,m.referee_partner_name].filter(Boolean)},false,m);
    } catch (e) {warn(e);O.reload(true);}
  }
  // 運営が対戦票の選手とゲーム数を照合し、登録または訂正の内容を確定する欄を組み立てる。
  function resultForm(p,correct=false,source=null) {
    let required=p.required||3,decision=null,saving=false;
    const body=box("stack"),footer=box("buttons");
    const modal=openModal((correct?"結果を訂正　":"対戦票　")+p.code,body,footer,{trapFocus:true,canDismiss:()=>!saving});
    modal.classList.add("od-result");
    modal.querySelector(".modal-box").classList.remove("fi");
    function choose(left,right,walkover=0) {
      decision={left,right,walkover,opId:randomId()};
      render();
    }
    function render() {
      body.replaceChildren(box("summary",note(p.tournament+"　"+(p.table?p.table+"番台":"台未定")),title(p.event+"　"+p.round),
        p.referees?.length?note("審判　"+p.referees.join("・")):null,
        note((p.ticket?"原本 第"+p.revision+"版　対戦票 "+p.serial+"枚目　":"")+"進出先　"+link(p))));
      footer.replaceChildren();
      if (correct) body.append(box("alert","訂正前　"+(p.win?p.win+"番　":"")+p.score+"。次戦の用紙は失効します。次戦が進行中・終了済みなら訂正できません。"));
      const players=p.players.map((x,i)=>box("player",note((i?"右":"左")+"　"+origin(x)),title(x.source || x.seed?name(x):x.name),note(x.team)));
      if (!correct && p.status!=="on_table") {
        body.append(...players,box("alert","台に呼び出した後で再度読み取ってください。"));
        return;
      }
      if (!decision) {
        body.append(p.required?title(ruleLabel(required)):box("buttons",[3,2].map(n=>btn((2*n-1)+"ゲーム制",()=>{
          if (required===n) return;
          required=n;render();
          body.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
        },{"aria-pressed":String(required===n)}))),
          scoreGrid(required,players,choose,[btn("左の不戦勝",()=>choose(0,0,1)),btn("右の不戦勝",()=>choose(0,0,2))],p.players));
        footer.append(btn("両者棄権",()=>choose(0,0,3)));
        if (source) footer.append(btn("詳細入力・対戦票",()=>{modal.remove();O.openResultInput(source);}));
        return;
      }
      const {left,right,walkover,opId}=decision;
      const both=walkover===3,win=walkover || (left>right?1:2);
      const outcome=both?"両者棄権・勝者なし":name(p.players[win-1])+(walkover?" の不戦勝":" の勝ち");
      if (!both) players[win-1].classList.add("mp-winner");
      body.append(box("scores",players),box("outcome",title((walkover?"":left+" − "+right+"　")+outcome),
        note("紙の番号・勝者・ゲーム数を確認してください。")));
      const back=btn("入力に戻る",()=>{
        decision=null;render();
        const prior = walkover===3 ? footer.querySelector("button") : walkover ?
          body.querySelectorAll(".mp-scores button:not([data-score])")[walkover-1] :
          body.querySelector('[data-score="'+left+'-'+right+'"]');
        prior?.focus();
      });
      const go=action(correct?"訂正を確定":"この結果で確定",async()=>{
        if (saving || p.tid!==O.tournamentId) return;
        saving=true;
        back.disabled=go.disabled=true;
        const data={if_match:p.token,op_id:opId,winner_sets:walkover?0:required,loser_sets:Math.min(left,right),
          ...(p.ticket?{paper:p.ticket,required}:{}),...(both?{both_absent:true}:{winner_slot:win,walkover:!!walkover})};
        let r;
        try {
          r=await post("/api/matches/"+p.id+(correct?"/correct":"/finish"),data);
          if (r.id!==p.id) throw Error("保存結果を確認できませんでした。原本照合をご確認ください。");
        } catch (e) {saving=false;render();body.prepend(box("alert",e.message));return;}
        modal.remove();
        if (p.tid===O.tournamentId) afterResult(p,r);
      });
      footer.append(back,go);
      modal.querySelector(".modal-body").scrollTop=0;
      back.focus({preventScroll:true});
    }
    render();
  }
  function afterResult(p,r) {
    const tid=p.tid||p.tournament_id;
    if (!tid || O.tournamentId!==tid || A.activeTab!=="operations" || !O._selection) return false;
    const next=box("stack"),call=box("stack");
    const summary=box("stack",box("outcome",title(r.winner_name?"勝者　"+r.winner_name+"　"+(r.winner_sets?r.winner_sets+" − "+r.loser_sets:"不戦勝"):"両者棄権")),next,call);
    const desk=scanner(tid,summary);
    function current() {return desk.modal.isConnected && tid===O.tournamentId && A.activeTab==="operations";}
    function manual(table) {
      desk.modal.remove();
      O.openCallFlow({table});
    }
    async function refresh() {
      call.replaceChildren(note("空き台と審判を照合中…"));
      let data;
      try {
        const latest=loadDesk(tid,p.id);
        O.reload(true,latest.then(r=>r.state||r));
        data=(await latest).handoff;
        if (!data || data.error || !("call" in data)) throw Error(data?.error||"台配置を確認できません。");
      } catch(e) {
        call.replaceChildren(box("alert",e.message),btn("台配置を再確認",refresh));
        return;
      }
      if (!current()) return;
      const q=data.next,plan=data.call;
      if (q?.id) next.replaceChildren(note("進出先　"+q.round+"　"+q.code),title(q.players.map(name).join(" 対 ")),
        q.issues.length?box("alert",q.issues.join("　")):note(q.waiting?"もう一方の結果待ちです。":
        q.status==="on_table"?q.table+"番台に呼出済み":q.status==="completed"?"確定済み":"両者がそろいました。"));
      else next.replaceChildren(note(q?.error||"この試合からの進出先はありません。"));
      const reselect=btn("別の対戦を選ぶ",()=>manual(plan?.table));
      if (!plan) {
        call.replaceChildren(note(data.release?"審判待ちです。台配置で解除する台を確認してください。":"現在、空き台に呼べる対戦はありません。"),
          box("buttons",btn("台配置を再確認",refresh),btn("台配置に戻る",()=>desk.modal.remove())));
        return;
      }
      const m=plan.match,issued=m.paper_state==="issued",fixed=m.paper_state!=="unfixed";
      const who=i=>[m["player"+i+"_bracket_number"]?m["player"+i+"_bracket_number"]+"番":"",m["player"+i+"_name"]].filter(Boolean).join(" ");
      const label=issued?"呼出（発行済み）":plan.printer?"呼出・本部で印刷":"呼出・印刷";
      const go=action(plan.table+"番台に"+label,async()=>{
        if (!current() || !desk.lock(true)) return;
        go.disabled=reselect.disabled=true;
        let called=false;
        try {
          const sent=await post("/api/matches/"+m.id+"/call",{table_no:plan.table,expected_duty:plan.duty,if_match:m.op_token,op_id:randomId(),
            ...(issued?{}:plan.printer?{desk_print:true}:{print_paper:true})});
          if (sent.id!==m.id || sent.table_no!==plan.table) throw Error("呼出結果を確認できません。台配置を確認してください。");
          called=true;
          if (!current()) return;
          if (!issued && !plan.printer) await printCalled(sent.paper_ticket,tid,m.id,plan.table);
          summary.replaceChildren(title(plan.table+"番台に呼び出しました。"),note(issued?"発行済みの対戦票をお使いください。":
            plan.printer?"本部端末で用紙を確認してください。":"用紙を確認してください。印刷を中止した場合は「D 原本照合」から再発行できます。"));
        } catch(e) {
          call.replaceChildren(box("alert",(called?"呼出済みです。用紙をご確認ください。":"")+e.message),btn("台配置を再確認",refresh));
        } finally {
          desk.lock(false);
          O.reload(true);
          if (current()) desk.focus();
        }
      });
      call.replaceChildren(box("summary",note("次に呼べる対戦　"+plan.table+"番台"),
        title(m.event+"　"+m.round),title(who(1)+" 対 "+who(2)),
        note("審判　"+(plan.referees.join("・") || m.referee_name || (m.referee_required===0?"不要":"本部で手配")))),
        fixed?box("buttons",go,reselect):box("buttons",btn("台配置で呼出条件を確認",()=>manual(plan.table)),note("対戦票の発行には原本の固定が必要です。")));
    }
    refresh();
    return true;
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

  async function gameFormat(tid,events,load) {
    let cfg;
    try {
      cfg=await api.get(endpoint(tid)+"?rules=1");
      if (!cfg?.version || !Array.isArray(cfg.rows)) throw Error(cfg?.error || "ゲーム制を取得できませんでした。");
    } catch (e) {return warn(e);}
    if (tid!==O.tournamentId) return;
    const option=(value,label)=>h("option",{value},label);
    const event=h("select",{"aria-label":"種目",onChange:rounds},option("","大会全体"),events.map(x=>option(x.event,x.event)));
    const round=h("select",{"aria-label":"回戦",onChange:update});
    const rule=h("select",{"aria-label":"先取数"},option("3",ruleLabel(3)),option("2",ruleLabel(2)),option("0",""));
    const current=box("summary"),list=box("stack");
    function rounds() {
      const rows=events.find(x=>x.event===event.value)?.rows||[];
      round.replaceChildren(option("","全回戦"),...Array.from(new Set(rows.map(m=>m.round).filter(Boolean)),x=>option(x,x)));
      round.disabled=!event.value;
      update();
    }
    function update() {
      const find=(ev,rd)=>cfg.rows.find(x=>x.event===ev && x.round===rd)?.required;
      const value=find(event.value,round.value);
      const own=event.value || round.value;
      const defaultRule=round.value && find(event.value,"") || find("","");
      rule.lastElementChild.textContent=own?"上位設定を使用（"+(defaultRule?defaultRule+"先取":"入力時に選択")+"）":"入力時に選択";
      rule.value=String(value||0);
      current.replaceChildren(title("現在　"+ruleLabel(value||defaultRule)));
      list.replaceChildren(...cfg.rows.map(x=>note([x.event||"大会全体",x.round,ruleLabel(x.required)].filter(Boolean).join("　"))));
    }
    rounds();
    const save=action("ゲーム制を保存",async()=>{
      if (tid!==O.tournamentId || save.disabled) return;
      save.disabled=true;
      try {
        const r=await post(endpoint(tid)+"/format",{event:event.value,round:round.value,required:Number(rule.value),version:cfg.version});
        if (!r.version) throw Error("保存を確認できませんでした。");
        modal.remove();
        toast("ゲーム制を保存しました","ok");
        load();
      } catch (e) {warn(e);save.disabled=false;}
    });
    const modal=openModal("ゲーム制の設定",box("stack",note("原本を固定した試合に適用します。回戦、種目、大会全体の順で設定を優先します。"),
      event,round,current,rule,note("発行済みの対戦票・承認待ち・確定済みの試合は変更されません。"),list),save,{trapFocus:true});
  }
  // 呼び出した対戦の票を表示・再発行する操作を、試合の現在の状態に合わせて作る。
  function outputActions(tid,m,load) {
    const body={id:m.id,serial:m.serial,token:m.token};
    const check=btn("用紙を確認",async()=>{
      check.disabled=true;
      try {await post(endpoint(tid)+"/checked",body);load();}
      catch (e) {warn(e);check.disabled=false;}
    });
    const pdf=btn("PDF保存",async()=>{
      pdf.disabled=true;
      try {
        const r=await api.request(api.baseUrl+endpoint(tid)+"/pdf",{method:"POST",credentials:"same-origin",headers:api._headers(),
          redirect:"error",body:JSON.stringify(body)});
        if (!r.ok || !r.headers.get("content-type")?.includes("application/pdf"))
          throw Error((await r.json().catch(()=>null))?.error||"PDFを作成できませんでした。");
        const url=URL.createObjectURL(await r.blob());
        const a=h("a",{href:url,download:"対戦票_"+m.code+"_"+m.serial+".pdf"});
        document.body.append(a);a.click();a.remove();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
      } catch(e) {warn(e);}
      finally {pdf.disabled=false;}
    });
    return m.output==="unknown"?[check,pdf]:[pdf];
  }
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
      [["all","全試合"],["error","不一致"],["print","未発行"],["queued","印刷待ち"],["unknown","出力未確認"],["checked","受取確認済み"],["on_table","試合中"],["waiting","勝者待ち"],["completed","確定"]].map(([v,label])=>h("option",{value:v},label)));
    filter.value=prefs.filter;
    const auto=btn(printer?printer.paused?"印刷再接続中　停止":"自動印刷中　停止":"自動印刷を設定",()=>setup(tid),{className:"mp-btn mp-switch","aria-pressed":String(!!printer)});
    const revision=state.tournament.paper_report_revision || 0;
    const enabled=revision%2===1;
    const toggle=btn("選手報告　"+(enabled?"オン":"オフ"),async()=>{
      if (!confirm(tournament+"\n"+(enabled?"選手報告を停止しますか？ 届いた報告は本部で確認できます。":
        "この大会の対戦票を持つ人が、試合中の台番号と左右の原本番号を確認し、ゲーム数を報告できます。本部の承認まで結果は確定しません。受付を開始しますか？"))) return;
      toggle.disabled=true;
      try {
        await post(endpoint(tid)+"/reporting",{revision,enabled:!enabled});
        toast(enabled?"選手報告を停止しました":"選手報告を開始しました","ok");
      } catch(e) {warn(e);}
      finally {toggle.disabled=false;await O.reload();}
    },{"aria-pressed":String(enabled)});
    root.append(box("tools",h("h2",{},"原本照合と対戦票"),toggle,testLink(),auto,btn("ゲーム制の設定",()=>gameFormat(tid,list,load)),btn("再照合",load)),events,summary,box("tools",input,box("lookup",left,"対",right,btn("解除",clearSearch)),filter),output);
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
      const printState=m=>m.status==="completed" || m.waiting || m.automatic ? null :
        m.output==="queued" && m.status!=="on_table" ? "print":m.output==="none"?"print":m.output;
      for (const [key,label] of [["print","未発行"],["queued","印刷待ち"],["unknown","出力未確認"]]) {
        const n=ev.rows.filter(m=>printState(m)===key).length;
        if (n) count.append(btn(label+" "+n,()=>{prefs.filter=filter.value=prefs.filter===key?"all":key;draw();},{"aria-pressed":String(prefs.filter===key)}));
      }
      const pin=action(ev.revised?"紙を再照合して新版を固定":"紙と照合して原本を固定",async()=>{
        if (!confirm(tournament+"\n"+ev.event+"　"+ev.entries+"枠・"+ev.rows.length+"試合\n紙の原本と出場番号・氏名・シード・進出先はすべて一致していますか？\n固定後は組合せの編集をロックします。")) return;
        try {
          await post(endpoint(tid)+"/approve",{event:ev.event,digest:ev.digest,revision:ev.revision,recheck:ev.revised});
          toast("原本を固定しました。対戦票を発行できます。","ok");
          await load();
        } catch(e){warn(e);await load();}
      });
      summary.replaceChildren(count,box("tools",note(ev.entries+"枠の経路を検査　"+(ev.paperChecked && ev.ready?"原本照合表と全試合一致　":"")+(ev.revision?"原本 第"+ev.revision+"版　"+ev.digest.slice(0,8):
        "未固定です。紙の番号・氏名・シードと各進出先を照合してください。")),
        (ev.ready && !ev.revision) || ev.revised ? pin : null,ev.problems.map(text=>box("alert",text))));
      const q=prefs.q.trim().normalize("NFKC").toLowerCase().replace(/\s/g,"");
      const rows=ev.rows.filter(m=>{
        if ([left,right].some((f,i)=>f.value.trim() && f.value.normalize("NFKC").trim()!==String(m.players[i].no||""))) return false;
        if (q && ![m.code,m.round,m.block,...m.players.flatMap(x=>[x.name,x.team,x.source,x.no])].join(" ").normalize("NFKC").toLowerCase().replace(/\s/g,"").includes(q)) return false;
        return prefs.filter==="all" || (prefs.filter==="error" && m.issues.length) ||
          printState(m)===prefs.filter || m.status===prefs.filter;
      });
      function item(m) {
        const live=m.status==="on_table",done=m.status==="completed",bad=!!m.issues.length;
        const status=bad?"不一致":done?"確定":live?m.table+"番台":m.waiting?"勝者待ち":m.automatic?"対戦なし":"呼出前";
        const available=ev.revision && !ev.problems.length && !bad && !m.automatic && !m.waiting;
        const current=[...state.on_table,...state.callable].find(x=>x.id===m.id);
        const actions=box("buttons");
        if (available && !done && !current?.pending) {
          if (m.serial) actions.append(...outputActions(tid,m,load));
          actions.append(btn(m.serial?"再発行":m.queued?"ここで印刷":"対戦票を印刷",()=>issue(tid,m)));
        }
        if (available && done) actions.append(btn("結果訂正",()=>resultForm({...m,tid,tournament,event:ev.event},true)));
        if (!bad && current && !done && !m.automatic) {
          if (live) actions.append(action(current.pending?"報告を確認":"結果入力",()=>available && !current.pending ? resultForm({...m,tid,tournament,event:ev.event}) : handlers.open(current)));
          else actions.append(btn("呼び出す",()=>handlers.call(current)));
        }
        const row=box("row",
          box("round",title((m.block?m.block+"　":"")+m.round),note(m.code),m.required?note(ruleLabel(m.required)):null,h("span",{"data-kind":bad?"error":m.status},status)),
          ...m.players.map((x,i)=>box("side",x.from?btn(origin(x),()=>jump(x.from),{className:"mp-jump"}):note(origin(x)),
            title(name(x)),note(x.team),x.expected && x.expected!==x.no?box("alert","原本の進出者　"+x.expected+"番"):null)),
          box("next",m.next?btn(link(m),()=>jump(m.nextId),{className:"mp-jump"}):note(link(m)),
            title(done?(m.win?m.win+"番　":"")+m.score:m.serial?"発行済 "+m.serial+"枚目":""),
            printState(m) && printState(m)!=="print"?h("small",{className:m.output==="checked"?"":"mp-pending"},
              {queued:"印刷待ち",unknown:"出力未確認",checked:"受取確認済み"}[m.output]):null,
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
  // Chromeが前の票を処理中に次の印刷を呼ぶと、後の指示が無視される場合がある。
  let printing=Promise.resolve();
  function print(p,job=null,check=false) {
    const task=printing.then(()=>printOne(p,job,check));
    printing=task.catch(()=>{});
    return task;
  }
  async function printOne(p,job,check) {
    const frame=h("iframe",{title:"審判用対戦票　"+p.code,className:"mp-sheet"});
    document.body.appendChild(frame);
    const page=frame.contentDocument,win=frame.contentWindow;
    page.head.append(h("style",{},sheetStyle),h("title",{},"対戦票 "+p.code));
    const fit=text=>h("span",{className:"fit"},text);
    const qr=h("img",{alt:"大会進行の結果入力用QR",src:p.qr});
    const participant=x=>box("print",
      box("no",note(x.source|| (x.seed?"スーパーシード":"原本番号")),"No. "+x.no),
      x.people.map(y=>[h("div",{className:"person"},y.name),h("div",{className:"team"},y.team),
        h("div",{className:"other"},y.other.map(z=>z.event.replace(/男子|女子/g,"").replace("シングルス","単").replace("ダブルス","複")+" "+z.no+"番").join("　"))]));
    const sheet=h("article",{},h("header",{},h("div",{},title(fit(p.tournament)),fit([p.date,p.venue].filter(Boolean).join("　")),
      note(p.code+"　原本 第"+p.revision+"版　対戦票 "+p.serial+"枚目　／　結果入力用QR")),qr),
      h("section",{},box("event",note("種目"),fit(p.event)),box("stage",fit(p.round),note("第"+p.position+"試合")),
        box("court",note("コート番号"),p.court?String(p.court):"　　　　　")),
      h("main",{},participant(p.players[0]),box("result",note(p.required?ruleLabel(p.required):"ゲーム数"),h("div",{className:"score"},h("b"),"対",h("b")),
        note("結果はゲーム数のみ記入"),note("棄権は明記してください"),h("div",{className:"space"}),note(p.next?"勝者の進出先":"決勝"),p.next?note(link(p)):null),participant(p.players[1])),
      h("footer",{},title(fit("審判　"+(p.referees?.join("・") || "＿＿＿＿＿＿＿＿＿＿＿＿"))),
        h("div",{},p.test?"スマホの標準カメラで右上のQRを読み、リンクを開いてください。":p.reporting?"両者で確認し、右上のQRから本部に報告できます。勝者はこの用紙を本部へ。":"審判は結果を記入し、両者で確認してください。勝者はこの用紙を本部へ。"),
        h("div",{},p.test?"テスト送信専用です。大会の試合結果には反映されません。":p.sameCourtReferee ? "敗者は同じ台の次戦の審判です。ダブルスは2人とも台に残ってください。" :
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
      if (!p.test) {
        const current=await scan(p.ticket);
        if (current.id!==p.id || current.token!==p.token || p.tid!==O.tournamentId || (p.court && p.court!==current.table)) throw Error("対戦が更新されました。再照合してください");
      }
      if (job && (job!==printer || job.paused || (job.checked && document.hidden))) throw Error("印刷を停止しました。出力未確認の対戦票をご確認ください。");
      // afterprintは排紙の証明にはならない。用紙の確認状態は本部が更新する。
      if (check || job?.checked || testedHere()) {
        await new Promise((resolve,reject)=>{
          const done=()=>{clearTimeout(timeout);resolve();};
          const fail=()=>{win.removeEventListener("afterprint",done);reject(Error("印刷の終了を確認できません。印刷待ちと用紙を確認してください。"));};
          const timeout=setTimeout(fail,30000);
          win.addEventListener("afterprint",done,{once:true});
          try {win.focus();win.print();} catch {clearTimeout(timeout);fail();}
        });
        setTimeout(()=>frame.remove(),500);
      } else {
        win.addEventListener("afterprint",()=>setTimeout(()=>frame.remove(),500),{once:true});
        win.focus();
        win.print();
        setTimeout(()=>frame.remove(),180000);
      }
    } catch(e) {frame.remove();throw e;}
  }
  TT.matchPaper={ledger,shortcut,button,read,stop,printCalled,guest,loadDesk,afterResult,quickResult};
})();
