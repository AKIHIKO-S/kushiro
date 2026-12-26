"use strict";

// 端末の通知許可、ブラウザの購読、大会側の登録を個別に照合する。確認操作で許可を求めない。
function watchCheck({supported,read,updateLabel}) {
  const el=id=>document.getElementById(id);
  const panel=el("watchCheck");
  const brief=el("watchBrief");
  const refresh=el("watchRefresh");
  const ios=/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1);
  const android=/Android/.test(navigator.userAgent);
  const installed=()=>navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  const guide=el("watchGuide"),qr=el("watchQr"),renew=el("watchRenew");
  const demoLink=new URL("/viewer/live/?demo=notify",location.origin);
  el("watchQrLink").href=demoLink.href;
  qr.ontoggle=()=>{
    const img=el("watchQrImage");
    if (qr.open && !qr.hidden && !img.hasAttribute("src"))
      img.src="/api/qr.svg?size=320&text="+encodeURIComponent(demoLink.href);
  };
  let fromQr=new URLSearchParams(location.search).get("demo")==="notify" && !new URLSearchParams(location.search).has("calls");
  function showGuide(demo) {
    guide.hidden=!current;
    qr.hidden=el("watchQrLabel").hidden=el("watchGuideTest").hidden=!demo;
    if (!demo) qr.open=false;
    if (fromQr && demo) {
      guide.open=true;
      fromQr=false;
    }
  }
  guide.ontoggle=()=>{
    if (!guide.open) return;
    el("watchIos").open=ios;
    el("watchAndroid").open=android;
    qr.open=!qr.hidden && !ios && !android;
  };
  const key=id=>"ktta.watch.test."+id;
  const time=ms=>new Date(ms).toLocaleString("ja-JP",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
  let current,latest,request,verified=false,advice="",lastResult=null;
  const reason={
    preparing:"通知を準備中",sending:"送信中",accepted:"配信サービスが受付",
    denied:"通知が拒否されています",unsupported:"この環境では送信不可",permission:"許可されていません",
    subscription:"端末の登録に失敗",expired:"通知先が失効",network:"送信結果を確認できません",
    busy:"回数制限に到達",failed:"配信サービスへの送信失敗",changed:"試合の変更で送信中止",
    registration:"応援登録を確認してください",disabled:"サービス停止中",invalid:"登録内容を確認してください"
  };
  function line(name,value,warn=false) {
    const dd=el("watch"+name);
    dd.textContent=value;
    dd.toggleAttribute("data-warning",warn);
  }
  function settings() {
    if (ios && !installed()) return "Safariの共有から「ホーム画面に追加」を選び、追加したアイコンから開いてください。";
    if (ios) return "iPhone・iPadの「設定」で観戦アプリの通知許可とロック画面の表示、集中モードを確認してください。";
    if (android) return "Chromeでこのサイトの通知を許可し、Androidの設定でもChromeの通知とサイレントモードを確認してください。";
    return "ブラウザでこのサイトの通知を許可し、端末の通知設定と集中モードを確認してください。";
  }
  function render() {
    const {demo,players,busy}=read();
    showGuide(demo);
    const tx=latest?.code, receipt=latest?.receipt;
    const waiting=tx==="preparing" || tx==="sending";
    const warning=!!tx && tx!=="accepted" && !waiting;
    const perm=!supported()?"unsupported":Notification.permission;
    const label={granted:"許可済み",denied:"拒否",default:"未選択",unsupported:"この環境では利用不可"}[perm];
    line("Permission",label,perm!=="granted");
    renew.disabled=perm==="denied" || perm==="unsupported" || waiting || busy;
    renew.textContent=players.length?"応援通知を再登録":"この端末を再登録";
    el("watchRenewHint").textContent=renew.disabled && !waiting && !busy ?
      "通知を許可したら、この画面に戻って「再確認」を押してください。" :
      players.length?"この端末で選んだ"+players.length+"人で、この大会の登録を7日間更新します。ロック画面に台番号と相手の姓が表示されます。":
      "端末の通知先だけを登録します。呼び出し通知には応援選手の選択が必要です。";
    line("Delivery",!tx?(demo?"未実施":"デモ大会で確認できます"):
      reason[tx]+"（"+time(latest.at)+"）",warning);
    line("Received",receipt?time(receipt.at)+"　"+(receipt.shown?"受信済み":"受信済み・表示処理に失敗"):
      tx==="accepted" || tx==="network"?"受信未確認":"—",receipt?.shown===false);
    brief.textContent=perm!=="granted"?label:waiting?"送信中":receipt?.shown===false?"表示処理に失敗":
      receipt?"テスト受信済み":warning?"送信を要確認":tx==="accepted"?"受信未確認":verified?"登録済み":"許可済み";
    const hints=[];
    if (perm==="unsupported" || perm==="denied" || (ios && !installed())) hints.push(settings());
    else if (perm==="default") hints.push("「応援・通知を開く」から選手を選んで通知をオンにし、端末の確認画面で許可してください。");
    else {
      if (advice) hints.push(advice);
      if (tx==="expired") hints.push("テスト時の通知先が失効しました。下のボタンで再登録し、もう一度テストしてください。");
      else if (tx==="busy") hints.push("1分ほど待ってから再度お試しください。");
      else if (tx==="changed") hints.push("最新の台番号を確認してから、もう一度送ってください。");
      else if (tx==="failed" || tx==="disabled") hints.push("配信側で送信できませんでした。時間をおいてから再度お試しください。");
      else if (tx==="network" && !receipt) hints.push("通信状態を確認し、再確認してください。届いていない場合だけ再送してください。");
      else if (tx==="subscription" || tx==="invalid") hints.push("通常のブラウザで開き、通信と通知設定を確認してからお試しください。");
      if (receipt) hints.push("通知が見えない場合は、"+settings());
      else if (tx==="accepted") hints.push("配信受付後も受信が確認できない場合は、通信状態を確認し、少し待って再確認してください。");
      if (!hints.length) hints.push("端末のロック画面や通知音の設定は、この画面から確認できません。");
    }
    el("watchAdvice").replaceChildren(...hints.map(text=>TT.h("p",{},text)));
  }
  // 送信より先に受信処理が完了する場合がある。直近のテスト番号が一致したときだけ反映する。
  function receive(r) {
    if (!r || !latest || latest.id!==r.testId || typeof r.shown!=="boolean" || !Number.isFinite(r.at)) return;
    latest.receipt={shown:r.shown,at:r.at};
    render();
  }
  async function restoreReceipt() {
    if (!latest?.id || !("caches" in window)) return;
    try {
      const hit=await caches.match("/viewer/live/_receipt/"+latest.id,{cacheName:"ktta-watch-tests-v1"});
      if (hit) receive(await hit.json());
    } catch {}
  }
  navigator.serviceWorker?.addEventListener("message",e=>{
    if (e.origin===location.origin) receive(e.data?.watchReceipt);
  });
  function record(id,code) {
    if (latest?.id!==id) latest={id,at:Date.now()};
    latest.code=code;
    // この端末内の最新の結果だけを残す。氏名や送信先、APIの生のエラーは保存しない。
    try {localStorage.setItem(key(current),JSON.stringify({id,at:latest.at,code}));} catch {}
    render();
    if (code==="accepted") restoreReceipt();
  }
  function reset(id) {
    current=id;
    request=null;
    latest=null;
    lastResult=null;
    verified=false;
    advice="";
    guide.open=false;
    guide.hidden=!id;
    qr.open=false;
    el("watchRenewResult").textContent="";
    panel.hidden=!id;
    panel.open=false;
    refresh.disabled=false;
    if (!id) return;
    try {
      const saved=JSON.parse(localStorage.getItem(key(id)));
      if (/^[0-9a-f]{32}$/.test(saved?.id) && Object.hasOwn(reason,saved.code) && Number.isFinite(saved.at)) {
        latest=saved;
        if (["preparing","sending"].includes(saved.code)) latest.code="network";
      }
    } catch {}
    render();
    restoreReceipt();
  }
  // 登録し直す前に送ったテストの受信結果を、新しい通知先の成功・失敗として見せない。
  function renewed() {
    latest=null;
    try { localStorage.removeItem(key(current)); } catch {}
    render();
  }
  let hasDevice=false;
  async function inspect() {
    if (!current) return;
    const token=request=Symbol(),id=current;
    const {players,expires}=read();
    verified=false;
    lastResult=null;
    advice="";
    hasDevice=false;
    refresh.disabled=true;
    line("Device","確認中…");
    line("Registration","確認中…");
    render();
    restoreReceipt();
    try {
      if (!supported() || Notification.permission!=="granted") {
        line("Device","利用できません");
        line("Registration",players.length?"画面で応援 "+players.length+"人・通知未確認":"未確認");
        return;
      }
      const reg=await navigator.serviceWorker.getRegistration("/viewer/live/");
      const sub=reg?.scope===location.origin+"/viewer/live/" && reg.active ? await reg.pushManager.getSubscription():null;
      if (token!==request) return;
      if (!sub) {
        line("Device","通知先が未登録",true);
        line("Registration",players.length?"画面で応援 "+players.length+"人":"未登録");
        advice="「応援・通知を開く」で選手を選び、通知をオンにしてください。";
        lastResult=false;
        return;
      }
      hasDevice=true;
      line("Device","通知先を登録済み");
      const res=await fetch("/api/public/tournaments/"+encodeURIComponent(id)+"/watch/status",{
        method:"POST",cache:"no-store",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({subscription:sub.toJSON(),players}),signal:AbortSignal.timeout(10000)
      });
      if (!res.ok) throw Error();
      const r=await res.json();
      if (token!==request) return;
      if (!r.enabled) {
        line("Registration","通知サービス停止中",true);
        advice="時間をおいて「再確認」を押してください。";
      } else if (!r.registered) {
        const expired=expires>0 && expires<=Date.now();
        line("Registration",expired?"有効期限切れ":players.length?"画面のみ "+players.length+"人":"未登録",true);
        advice="呼び出しを受け取るには「応援・通知を開く」で選手を選び、通知をオンにしてください。";
      } else {
        verified=r.same;
        line("Registration",r.count+"人・"+time(r.expires)+"まで"+(r.same?"":"（端末と不一致）"),!r.same);
        if (!r.same) advice="大会側とこの端末で応援選手が異なります。「応援・通知を開く」で選び直してください。";
      }
      lastResult=verified;
    } catch {
      if (token!==request) return;
      if (el("watchDevice").textContent==="確認中…") line("Device","確認できません",true);
      line("Registration","確認できません",true);
      advice="通信状態を確認し、「再確認」を押してください。";
    } finally {
      if (token===request) {
        refresh.disabled=false;
        render();
        updateLabel();
      }
    }
  }
  panel.ontoggle=()=>{if(panel.open) inspect();};
  refresh.onclick=inspect;
  el("watchSettings").onclick=()=>el("watchPlayers").click();
  document.addEventListener("visibilitychange",()=>{
    if (document.hidden || !current) return;
    if (panel.open) inspect();
    else {render();restoreReceipt();updateLabel();}
  });
  return {reset,inspect,record,render,renewed,hasDevice:()=>hasDevice,confirmed:()=>lastResult};
}
