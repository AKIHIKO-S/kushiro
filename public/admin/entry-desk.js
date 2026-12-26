// 受付台帳(申込集計モードの受付画面) — 2026-11-15 オーナー承認の見本「受付台帳 サイト調」を移植。
// 画面: #list(大会を選ぶ) / #desk/<id>(受付) / #more(その他=既存画面への入口)。
// 既存の管理画面(A)の部品を流用する: 修正=A.openSubmissionEdit / 手入力=A.openManualSubmission /
// フォーム設定=A.openEntryFormGenerator / 集計表=A.downloadAggregation / 名簿=A.openAuthedHtmlWindow。
// 純関数 shortEventName は node のテストからも読めるよう UMD で公開する。
(function (root) {
  "use strict";

  // ── 種目の略称(表の見出し用)。正式名は title/aria-label に残す ──
  function shortOne(name) {
    const n = String(name || "").replace(/\s+/g, "");
    if (!n) return "";
    const sex = /混合|ミックス/.test(n) ? "混" : /女子|女性/.test(n) ? "女" : /男子|男性/.test(n) ? "男" : "";
    if (/団体/.test(n)) return sex + "団体戦";
    if (/ダブルス|複/.test(n)) return sex + "D";
    const lv = (n.match(/^(一般|中学|高校|小学|大学|シニア|ジュニア|カデット|ホープス|カブ|バンビ|ユース|ラージ|壮年|成年|教員|家庭婦人|レディース)/) || [])[1];
    if (/シングルス|単/.test(n) && sex) return (lv || "") + sex;
    return n.slice(0, 5);
  }
  function shortEventName(name, all) {
    const s = shortOne(name);
    if (!Array.isArray(all)) return s;
    const clash = all.filter(x => x !== name && shortOne(x) === s).length > 0;
    return clash ? String(name || "").replace(/\s+/g, "").slice(0, 6) : s;
  }
  if (typeof module === "object" && module.exports) { module.exports = { shortEventName }; return; }

  const doc = root.document;
  const ROUTE = { web: "ウェブ申込", excel: "Excel取込", manual: "本部で入力" };
  const WD = "日月火水木金土";
  let deskViewport;
  const isPC = () => deskViewport.matches;
  let renderedPC, listFocus;
  const store = {
    get(k) { try { return root.localStorage.getItem(k) || ""; } catch (_) { return ""; } },
    set(k, v) { try { root.localStorage.setItem(k, v); } catch (_) {} },
  };

  function h(tag, attrs) {
    const el = doc.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v == null || v === false) return;
      if (k === "class") el.className = v;
      else if (k.indexOf("on") === 0 && typeof v === "function") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    });
    [].slice.call(arguments, 2).flat(Infinity).forEach(c => {
      if (c == null || c === false) return;
      el.appendChild(typeof c === "object" ? c : doc.createTextNode(String(c)));
    });
    return el;
  }
  const toast = (m, k) => { try { root.TT.toast(m, k); } catch (_) {} };
  const api = () => root.TT.api;
  // 管理画面の A は script 直下の const(=window には載らない)。同じグローバル字句環境から参照する
  // eslint-disable-next-line no-undef
  const app = () => (typeof A !== "undefined" ? A : root.A);

  function jpDate(d, withWd) {
    const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return String(d || "");
    const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return (+m[2]) + "月" + (+m[3]) + "日" + (withWd ? "（" + WD[dt.getUTCDay()] + "）" : "");
  }
  function leftLabel(n) {
    if (n == null) return "";
    if (n > 0) return "あと" + n + "日";
    if (n === 0) return "今日まで";
    return "";
  }
  function jpDateTime(value) {
    if (!value) return "日時未記録";
    const raw = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.replaceAll("-", "/") + "（時刻未記録）";
    // SQLiteのlocaltime保存値は日本時間。閲覧端末のタイムゾーンでは解釈しない。
    const local = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw);
    const date = new Date(typeof value === "number" ? value : local ? raw.replace(" ", "T") + "+09:00" : raw);
    if (!Number.isFinite(date.getTime())) return "日時未記録";
    return new Intl.DateTimeFormat("ja-JP", {timeZone:"Asia/Tokyo", year:"numeric", month:"2-digit", day:"2-digit",
      hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23"}).format(date);
  }

  function mailDateText(mail) {
    if (mail.recipient === "change" && (mail.applicant_sent || mail.admin_sent || mail.state !== "sent")) {
      const remaining = mail.state === "restore_hold" ? "照合対象" : "未送信";
      return "（申込者：" + (mail.applicant_sent ? "送信済み " + jpDateTime(mail.applicant_sent_at) : remaining) +
        "／事務局：" + (mail.admin_sent ? "送信済み " + jpDateTime(mail.admin_sent_at) : remaining) + "）";
    }
    return mail.state === "sent" ? "（" + jpDateTime(mail.sent_at) + "）" : "";
  }

  // ── 状態 ──
  const S = { view: "", tid: "", data: null, q: "", only: "all", picked: "", sort: "", dir: 1, ev: "", lq: "", lsort: "", lstate: "all", drawer: null, backBar: null, root: null, main: null, listBox: null, sel: new Set() };

  function ensureRoot() {
    if (S.root) return;
    S.root = h("div", { id: "entryDesk" });
    doc.body.insertBefore(S.root, doc.body.firstChild);
  }

  const isFull = () => !app().entryOnly;   // 大会運営モード(ベータ版)
  // 受付の選択を進行中の大会や、統計専用の過去大会と混同しない。
  let currentCup = "", homeMode = "event", soonOnly = false, deskReturn = null;
  function top(active) {
    if (S.root) S.root.setAttribute("data-page",active);
    // 統計だけにある「集計表の大会」は受付の画面を持たないので、受付の行き先にしない
    const last = currentCup || (S.tid && !S.tid.startsWith("participation:") ? S.tid : "") || store.get("ktta.desk.last");
    const nav = navigation(active === "tour" ? "list" : active, last);
    return h("header", { class: "ed-top kh-top", "data-page":active },
      h("a", { class: "ed-top__brand", href: "#list" },
        h("img", { class: "ed-top__logo", src: "/shared/assets/ktta-logo-256.png", alt: "" }),
        h("span", { class: "ed-top__org" }, "釧路卓球協会", h("small", { lang: "en" }, "KUSHIRO TABLE TENNIS ASSOCIATION")),
        h("span", { class: "ed-top__platform", lang: "en" },
          h("img", { class: "ed-top__platform-logo", src: "/shared/ktta-logo.svg", width: "144", height: "36", alt: "KTTA Platform" }),
          h("span", { class: "ed-top__platform-compact" },
            h("img", { src: "/shared/ktta-mark.svg", width: "18", height: "18", alt: "" }),
            h("span", {}, "KTTA", h("br", {}), "Platform")),
          h("small", { class: "ktta-release" }, doc.querySelector?.('meta[name="ktta-release-version"]')?.content || ""))),
      h("span", { class: "ed-top__sub" }, isFull() ? "大会運営(ベータ版)" : "申込の受付"),
      root.TT.associationLink?.(),
      (app().buildBell ? app().buildBell() : null),   // 通知の鈴(新しい申込・変更の数)

      h("nav", { class: "ed-top__nav", "aria-label": "主な画面" }, nav),
      who());
  }
  // 誰でログイン中か+ログアウト(狭い画面では「その他」の先頭に出す)
  function who() {
    const s = app().session;
    if (!s) return null;
    return h("div", { class: "ed-top__who" },
      h("span", { class: "ed-top__name", title: s.label }, s.label),
      h("span", { class: "ed-top__role" }, s.role),
      h("button", { class: "ed-top__out", type: "button", onclick: accountSheet }, "アカウント"));
  }
  // ログインの設定(パスキー・予備コード)。運営アカウントで入ったときだけ(管理キーには本人の設定がない)
  const loginSettings = (before) => {
    const s = app().session;
    if (!s || s.kind !== "account" || !root.LoginSecurity) return null;
    return h("button", { class: "ed-btn", type: "button", onclick: () => { if (before) before(); root.LoginSecurity.openSettings(); } }, "ログインの設定");
  };
  // アカウントの操作(ログインの設定・ログアウト・オーナーのシステム管理)。ナビには出さず、ここにまとめる
  function accountSheet() {
    const s = app().session;
    sheet("アカウント", [
      app().buildModeSwitch?.(),
      s ? h("p", { class: "ed-sub", style: "margin:8px 0 14px" }, "ログイン中: ", h("b", {}, s.label), "（" + s.role + "）") : null,
      h("div", { class: "ed-btns" },
        s?.owner && s.kind === "account" ? h("button", { class: "ed-btn", type: "button",
          onclick: () => { closeSheet(); app().fromList("ownerAudit", { loginsOnly: true }); } }, "ログイン履歴") : null,
        loginSettings(closeSheet),
        h("button", { class: "ed-btn", type: "button", onclick: () => { closeSheet(); app().fromList("exportReportCSV", true); } }, "全選手 CSV"),
        !app().entryOnly && !app().spectatorOnly ? h("button", { class: "ed-btn", type: "button", onclick: () => { closeSheet(); app().fromList("exportReportCSV", false); } }, "全試合 CSV") : null,
        s && s.owner ? h("button", { class: "ed-btn", type: "button", onclick: () => { closeSheet(); app().fromList("openOwnerPanel"); } }, "システム管理（オーナー）") : null,
        s && s.owner ? h("button", { class: "ed-btn", type: "button", onclick: () => { closeSheet(); app().fromList("openSettings"); } }, "管理設定") : null,
        h("button", { class: "ed-btn ed-btn--danger", type: "button", onclick: () => app().logout() }, "ログアウト")),
    ]);
  }

  function frame(active, body) {
    ensureRoot();
    doc.documentElement.classList.add("desk-on");
    doc.documentElement.classList.remove("desk-head-only");
    if (S.backBar) { S.backBar.remove(); S.backBar = null; }
    S.root.textContent = "";
    S.main = h("main", {}, body);
    S.root.append(top(active), S.main);
  }

  function failBox(msg, retry) {
    return h("div", { class: "ed-loading", role: "alert" },
      h("p", { style: "margin:0 0 10px" }, msg || "読み込めませんでした。"),
      h("button", { class: "ed-btn", type: "button", onclick: retry }, "もう一度読み込む"));
  }

  function historicalResultsLink(t) {
    if (!t.date || t.date >= new Date().toLocaleDateString("sv-SE", {timeZone:"Asia/Tokyo"})) return null;
    return h("a", {class:"ed-btn ed-btn--main",href:"/admin/historical-results.html?tournament="+encodeURIComponent(t.id)}, "過去結果の確認・入力");
  }

  // 同じ行き先を画面幅に合わせて、左メニュー・上部タブ・下部タブに並べ替える。
  const icons = {
    home:"M3 10L12 3L21 10V21H15V14H9V21H3Z",
    list:"M3 5H21V21H3ZM3 10H21M8 3V7M16 3V7M8 15H10M14 15H16",
    desk:"M8 5H4V21H20V5H16M9 3H15V7H9ZM8 12H16M8 16H14",
    statistics:"M4 20V12H7V20ZM11 20V4H14V20ZM18 20V9H21V20Z",
    operations:"M2 5H22V19H2ZM12 5V19M2 12H22",
    players:"M16 8A4 4 0 1 1 8 8A4 4 0 1 1 16 8M4 21A8 7 0 0 1 20 21",
    teams:"M12 8A4 4 0 1 1 4 8A4 4 0 1 1 12 8M2 21Q2 15 8 15T15 21M16 5Q22 8 16 12M17 15Q22 16 22 21",
    history:"M3 4V10H9M3 10A9 9 0 1 1 5 18M12 7V13L16 15",
    more:"M4 12h1M11 12h1M18 12h1",
    league:"M7 4H17V10A5 5 0 0 1 7 10ZM7 6H3Q3 13 7 12M17 6H21Q21 13 17 12M12 15V20M7 21H17",
  };
  function glyph(key) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns,"svg"), path = doc.createElementNS(ns,"path");
    svg.setAttribute("viewBox","0 0 24 24");
    svg.setAttribute("aria-hidden","true");
    path.setAttribute("d",icons[key] || icons.teams);
    svg.append(path);
    return svg;
  }
  function navigation(active, last) {
    const link = (key, label, to, short, extra = "") => h("a", {
      href: to || "#"+key, class: "kh-nav "+extra, "aria-current": active === key ? "page" : null,
    }, glyph(key), h("span", {}, label), short ? h("small", {}, short) : null);
    return [
      link("home","大会ホーム","#home","ホーム"), link("list","大会一覧","#list","大会"),
      h("b",{},"申込集計"), link("desk","申込受付",last ? tournamentHref({id:last},true) : "#reception","受付"),
      link("statistics","申込統計","#statistics"+(last ? "/"+encodeURIComponent(last) : ""),"統計"),
      link("players","選手DB",null,null,"kh-sub"), link("teams","チームDB",null,null,"kh-side"),
      h("b",{},"大会運営　試験中"), link("operations",isFull()?"大会進行":"台の割り当て",null,isFull()?"進行":"台割","kh-side"),
      link("history","過去結果","/admin/historical-results.html?queue=1",null,"kh-side"),
      link("league","くしろリーグ","#league",null,"kh-side"),
      isFull() ? link("coaches","監督・申請",null,null,"kh-side") : null,
      link("more","その他",null,"その他"),
    ];
  }

  const dayKey = () => new Date().toLocaleDateString("sv-SE", {timeZone:"Asia/Tokyo"});
  const tournamentHref = (t, desk = false) => (isFull() ? desk ? "#reception/" : "#t/" : "#desk/") + encodeURIComponent(t.id);
  const stateText = {open:"受付中",before:"受付前",closed:"受付終了"};
  function dateRow(t, desk) {
    return h("a",{class:"kh-row",href:tournamentHref(t,desk)},
      h("time",{datetime:t.date || null},t.date ? [+t.date.slice(5,7)+"月", h("b",{},+t.date.slice(8,10))] : "未定"),
      h("span",{},h("strong",{},t.name),h("small",{},t.venue || "会場未定")),
      h("em",{class:"kh-"+t.state},stateText[t.state]), h("i",{"aria-hidden":"true"},"›"));
  }
  // 公開済みの競技写真ごとに顔とラケットを含む縦位置を決める。前回と同じ写真は続けない。
  function homePhoto() {
    const positions = [23, 38, 42, 43, 32, 45, 44, 37];
    const last = store.get("ktta.home.photo");
    const choices = positions.map((_,i) => String(i)).filter(i => i !== last);
    const index = Number(choices[Math.floor(Math.random()*choices.length)]);
    store.set("ktta.home.photo", String(index));
    const file = n => "/shared/assets/20261226-rally"+(n ? n+1 : "")+".jpg";
    const photo = h("img",{class:"kh-photo",alt:"",fetchpriority:"high",src:file(index)});
    photo.style.objectPosition = "center "+positions[index]+"%";
    photo.addEventListener("error", () => {
      if (photo.getAttribute("src") === file(0)) {
        photo.closest(".kh-feature")?.classList.add("kh-no-photo");
        photo.remove();
      } else {
        photo.style.objectPosition = "center "+positions[0]+"%";
        photo.src = file(0);
      }
    });
    return photo;
  }

  function receptionSummary(t) {
    const r = t.reception;
    const num = n => n.toLocaleString("ja-JP");
    const metric = (label,n,unit,note,fee=false) => h("div",{},h("a",{
      href:fee ? "#statistics/"+encodeURIComponent(t.id) : tournamentHref(t,true)
    },label,
      h("strong",{},n===null?"—":num(n),n===null?null:h("small",{},unit)),h("span",{},note)));
    const feeNote = r.unknown ? "金額不明 "+num(r.unknown)+"枠を除く" : r.estimated ? "設定額を含む" : "出場確定分";
    return h("section",{class:"kh-counts","aria-label":"申込集計"},
      h("div",{class:"kh-metrics"},
        metric("申込チーム数",r.teams,"チーム",r.ungrouped?"団体名なし "+num(r.ungrouped)+"枠を除く":"同じ団体名は1チーム"),
        metric(r.unmatched?"参加人数（参考）":"参加人数",r.missing && !r.participants ? null : r.participants,"人","延べ "+num(r.appearances)+"人"),
        metric("出場確定",r.slots,"枠",num(r.events.length)+"種目"),
        metric("参加費合計",r.unknown && r.unknown===r.slots?null:r.fee,"円",feeNote,true)),
      h("p",{class:"kh-compact-note"},r.ungrouped?"団体名なし "+num(r.ungrouped)+"枠を除く":"同じ団体名は1チーム"," ／ 延べ ",num(r.appearances),"人 ／ ",num(r.events.length),"種目 ／ 参加費は",feeNote),
      r.unmatched ? h("p",{class:"kh-note"},"選手ID未照合 "+num(r.unmatched)+"枠。参加人数は氏名と所属でも重複を除いた参考値です。",r.missing?"氏名未入力分は含みません。":"") : null,
      r.pending ? h("a",{class:"kh-pending",href:tournamentHref(t,true)},"承認待ち "+num(r.pending)+"枠を確認する（集計対象外）　›") : null);
  }

  function receptionEvents(t) {
    const rows = t.reception.events;
    const peak = rows[0]?.count;
    const eventRow = e => h("li",{},h("span",{},e.name),
      h("meter",{min:"0",max:peak,value:e.count,"aria-hidden":"true"}),
      h("b",{},e.count.toLocaleString("ja-JP"),h("small",{},e.kind==="team"?"チーム":e.kind==="doubles"?"組":"人")));
    return h("section",{},h("h2",{},"種目別の申込",h("a",{href:"#statistics/"+encodeURIComponent(t.id)},"申込統計を見る")),
      rows.length ? h("ul",{class:"kh-events"},rows.slice(0,6).map(eventRow)) : h("p",{class:"kh-empty"},"出場が確定した種目はまだありません。"),
      rows.length>6 ? h("details",{class:"ed-fold"},h("summary",{},"ほか"+(rows.length-6)+"種目"),h("ul",{class:"kh-events"},rows.slice(6).map(eventRow))) : null);
  }

  async function showHome(selectedId) {
    S.view = "home";
    frame("home",h("p",{class:"ed-loading",role:"status"},"大会を確認中…"));
    const main = S.main;
    const first = app().firstTournaments;
    app().firstTournaments = null;
    let data;
    try {
      data = await ((!selectedId && first) || api().get("/api/entry-desk/tournaments?view=home"+(selectedId?"&tid="+encodeURIComponent(selectedId):"")));
    } catch (_) {}
    if (S.view !== "home" || main !== S.main) return;
    if (!Array.isArray(data?.items)) return main.replaceChildren(failBox("大会を読み込めませんでした。",()=>showHome(selectedId)));
    const today = dayKey(), items = data.items;
    const t = items.find(t=>t.reception);
    if (!t && selectedId) currentCup = "";
    if (!t && selectedId) return main.replaceChildren(failBox("対象の大会が見つかりません。",()=>showHome("")));
    currentCup = t?.id || "";
    main.parentElement.querySelector(".ed-top")?.replaceWith(top("home"));
    const upcoming = items.filter(x=>x!==t && x.state!=="closed" && (!x.date || x.date>=today));
    const switcher = items.length>1 ? h("select",{"aria-label":"集計する大会を変更",onchange:e=>{
      root.location.hash="home/"+encodeURIComponent(e.target.value);
    }},items.map(x=>h("option",{value:x.id,selected:x===t},[x.date||"日付未定",x.name].join("　")))) : null;
    const deadline = t?.deadline ? "締切 "+jpDate(t.deadline,true)+(t.state==="open" && t.days_left!=null ? "　"+leftLabel(t.days_left):"") : "";
    const wrap = h("div",{class:"kh-home"},
      h("div",{class:"kh-head"}, h("div",{},h("h1",{},"大会ホーム"),today.slice(0,4)+"年"+jpDate(today,true)),switcher ? h("label",{class:"kh-switch"},h("span",{},"大会を切替　⌄"),switcher) : null,h("a",{href:"#list"},glyph("list"),"大会一覧")),
    );
    const warnLink = t?h("a",{href:tournamentHref(t,true)+"/warn"},"要確認　›"):null;
    const feature = h("section",{class:"kh-feature"},homePhoto(),
        h("div",{},h("strong",{},t ? stateText[t.state] : "大会の準備"),
          deadline ? h("span",{class:"kh-deadline"},deadline) : null,
          h("h2",{},t?.name ? t.name.split(/([ぁ-ん]*[ァ-ヺー]{3,})/).map((part,i)=>i%2?h("span",{},part):part) : "大会を登録してください"),
          h("p",{},t ? [t.date ? t.date.slice(0,4)+"年"+jpDate(t.date,true) : "日付未定",t.venue].filter(Boolean).join("　") : ""),
          h("div",{class:"kh-actions"}, h("a",{href:t?tournamentHref(t,true):"#list"},t?"受付台帳を開く":"大会一覧へ","　→"),
            warnLink)));
    const summary = t ? receptionSummary(t) : null;
    const schedule = items.filter(x=>x.state==="open").sort((a,b)=>
      (a.deadline||"9999").localeCompare(b.deadline||"9999") || a.name.localeCompare(b.name,"ja"));
    const count = h("span",{"aria-live":"polite"},"…");
    const panel = h("div",{class:"kh-panel"});
    const tabs = h("nav",{class:"kh-tabs","aria-label":"大会ホームの表示"});
    const labels = {event:"大会別",due:"締切順",review:"要確認"};
    for (const [key,label] of Object.entries(labels)) {
      tabs.append(h("button",{type:"button",onclick:()=>{ homeMode=key; draw(); }},label,key==="review"?count:null));
    }
    const record = h("a",{class:"kh-record",href:"/admin/historical-results.html?queue=1"},"登録・記録の確認　過去結果のID未照合　›");
    const issues = h("div",{class:"kh-issues"});
    const near = x=>x.state==="open" && x.days_left!=null && x.days_left>=0 && x.days_left<=7;
    const filter = h("button",{type:"button",class:"kh-soon",onclick:()=>{
      soonOnly=!soonOnly;
      drawIssues();
    }},"締切まで7日以内");
    let reviews, failed=false;
    function drawIssues() {
      filter.setAttribute("aria-pressed",String(soonOnly));
      if (failed) {
        if (warnLink) warnLink.textContent="台帳で確認　›";
        count.textContent="—";
        return issues.replaceChildren(failBox("要確認の件数を取得できませんでした。",loadReviews));
      }
      if (!reviews) return issues.replaceChildren(h("p",{role:"status"},"台帳を確認中…"));
      const rowsFor = x=>reviews.get(x.id)||[];
      const total = Array.from(reviews.values()).reduce((n,rows)=>n+rows.length,0);
      count.textContent=String(total);
      if (warnLink) warnLink.textContent="要確認 "+rowsFor(t).length+"件　›";
      const all = homeMode==="review";
      const cups = all ? [...schedule,...(t && t.state!=="open"?[t]:[])] : t?[t]:[];
      const blocks = [];
      let shown=0;
      for (const x of cups) {
        if (all && soonOnly && !near(x)) continue;
        const rows=rowsFor(x);
        if (!rows.length) continue;
        shown+=rows.length;
        const url=tournamentHref(x,true)+"/warn";
        blocks.push(h("section",{},h("h2",{},all?x.name:"この大会の要確認",h("a",{href:url},rows.length+"件を見る　›")),
          all?h("p",{class:"kh-note"},x.deadline?"締切 "+jpDate(x.deadline,true):"締切未設定"):null,
          (all?rows:rows.slice(0,3)).map(r=>h("a",{class:"kh-review",href:url+"/"+encodeURIComponent(r.submission_id)},
            h("b",{},r.team_name||"団体名なし"),h("span",{},r.reasons.join("・"))))));
      }
      issues.replaceChildren(...(all?[h("p",{role:"status"},(soonOnly?"7日以内の":"対象の")+"申込 "+shown+"件")]:[]),
        ...(blocks.length?blocks:[h("p",{class:"kh-empty"},"確認が必要な申込はありません。")]));
    }
    async function loadReviews() {
      failed=false;
      drawIssues();
      let res;
      try { res=await api().get("/api/entry-desk/reviews?tid="+encodeURIComponent(currentCup)); } catch (_) {}
      if (S.main!==main || S.view!=="home") return;
      failed=!Array.isArray(res?.groups);
      if (!failed) reviews=new Map(res.groups.map(g=>[g.id,g.rows]));
      drawIssues();
    }
    function draw() {
      [...tabs.children].forEach((b,i)=>b.setAttribute("aria-pressed",String(Object.keys(labels)[i]===homeMode)));
      wrap.dataset.mode=homeMode;
      const info = ()=>h("div",{class:"kh-info"},feature,summary,t?receptionEvents(t):null);
      if (homeMode==="event") {
        panel.replaceChildren(feature,...(t?[summary,h("div",{class:"kh-cols"},receptionEvents(t),issues)]:[]),
          h("section",{class:"kh-other"},h("h2",{},"ほかの大会の受付",h("a",{href:"#reception"},"すべて見る")),
            upcoming.length ? upcoming.slice(0,5).map(x=>dateRow(x,true)) : h("p",{class:"kh-empty"},"ほかに受付中・受付前の大会はありません。")));
      } else if (homeMode==="due") {
        const deadlines = h("section",{},h("h2",{},"受付中の大会",h("a",{href:"#list"},"月表示へ")),
          schedule.length?schedule.map(x=>h("a",{class:"kh-due",href:"#home/"+encodeURIComponent(x.id),
            "aria-current":x===t?"true":null},h("strong",{},x.deadline?jpDate(x.deadline,true):"締切未設定"),
            h("b",{},x.name),h("span",{},x.days_left==null?"":leftLabel(x.days_left)),
            h("small",{},"申込 "+x.teams+"件　出場確定 "+x.entries+"枠"+(t===x?"　選択中":"")))):h("p",{},"受付中の大会はありません。"));
        panel.replaceChildren(h("div",{class:"kh-cols kh-split"},deadlines,info()));
      } else {
        panel.replaceChildren(h("div",{class:"kh-cols kh-split"},h("section",{},
          h("h2",{},"申込の要確認",filter),h("p",{class:"kh-note"},"受付中の全大会と選択中の大会が対象です。1申込を1件と数えます。"),
          issues,record),info()));
      }
      drawIssues();
    }
    wrap.append(tabs,panel);
    if (t && isFull()) wrap.append(h("div",{class:"kh-tools"},
      h("a",{href:tournamentHref(t)},"大会の詳細・組合せ"),
      h("a",{href:"#operations/"+encodeURIComponent(t.id)},"大会進行を開く（試験中）")));
    main.replaceChildren(wrap);
    draw();
    // 写真・集計は台帳の横断照合を待たずに表示する。
    loadReviews();
  }

  // 月を移動しても元の検索・絞り込み・並び順は変えない。同日開催は全大会を表示。
  function calendar(box, items, desk) {
    const dated = items.filter(x=>/^\d{4}-\d\d-\d\d$/.test(x.date)).sort((a,b)=>a.date.localeCompare(b.date));
    if (!dated.length) return box.replaceChildren();
    const today = dayKey();
    let picked = (dated.find(x=>x.date>=today) || dated.at(-1)).date;
    function draw(month, focus) {
      const start = new Date(month+"-01T00:00:00Z");
      const shift = n => new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+n,1)).toISOString().slice(0,7);
      const monthItems = dated.filter(x=>x.date.startsWith(month));
      const label = start.getUTCFullYear()+"年 "+(start.getUTCMonth()+1)+"月";
      const move = (n,title) => h("button",{type:"button","aria-label":title,onclick:()=>{
        const next = shift(n);
        picked = dated.find(x=>x.date.startsWith(next))?.date;
        draw(next,title);
      }},n<0?"‹":"›");
      const days = Array.from({length:new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+1,0)).getUTCDate()},(_,i)=>{
        const d = month+"-"+String(i+1).padStart(2,"0");
        const matches = monthItems.filter(x=>x.date===d);
        return matches.length ? h("button",{type:"button","aria-pressed":String(d===picked),"aria-label":jpDate(d,true)+" "+matches.length+"大会",
          onclick:()=>{picked=d;draw(month,jpDate(d,true)+" "+matches.length+"大会");}},i+1) : h("span",{},i+1);
      });
      const selected = monthItems.filter(x=>x.date===picked);
      box.replaceChildren(h("section",{class:"kh-calendar"},
        h("div",{},h("h2",{"aria-live":"polite"},label),move(-1,"前の月"),move(1,"次の月")),
        h("div",{class:"kh-days"},Array.from("日月火水木金土",v=>h("small",{},v)),Array.from({length:start.getUTCDay()},()=>h("span",{})),days),
        selected.length ? selected.map(t=>h("a",{href:tournamentHref(t,desk)},t.name,h("b",{},"詳細 ›"))) : h("p",{},"この月の大会はありません。")),
        h("section",{class:"kh-month"},h("h2",{},label+"の大会"),monthItems.map(t=>dateRow(t,desk)),
          dated.some(x=>x.date.slice(0,7)>month) ? [h("h2",{},"次の開催予定"),dated.filter(x=>x.date.slice(0,7)>month).slice(0,3).map(t=>dateRow(t,desk))] : null));
      if (focus) Array.from(box.querySelectorAll("button")).find(b=>b.getAttribute("aria-label")===focus)?.focus({preventScroll:true});
    }
    draw(picked.slice(0,7));
  }

  // ── 大会を選ぶ ──
  async function showList() {
    const path = root.location?.hash;
    const desk = path === "#reception", league = path === "#league";
    S.view = "list";
    frame(desk ? "desk" : league ? "league" : "list", h("p", { class: "ed-loading" }, "大会を読み込んでいます…"));
    const main = S.main;
    let d = null;
    const first = app().firstTournaments;
    app().firstTournaments = null;
    try { d = await (first || api().get("/api/entry-desk/tournaments")); } catch (_) {}
    if (S.view !== "list" || main !== S.main) return;
    if (!d || !Array.isArray(d.items)) {
      S.main.textContent = "";
      S.main.append(failBox(d && d.error ? d.error : "大会を読み込めませんでした。ログインし直すと直ることがあります。", showList));
      return;
    }
    if (league) {
      const cups = d.items.filter(t=>/くしろリーグ/.test(t.name));
      main.replaceChildren(h("div",{class:"ed-head"},h("h1",{},"くしろリーグ"),h("a",{href:"#list"},"大会一覧へ")),
        h("div",{class:"ed-more"},cups.length ? cups.map(t=>h("a",{class:"ed-more__row",href:"/admin/kushiro.html?tournament="+encodeURIComponent(t.id)+"&from=%23league"},
          h("b",{},t.name),h("span",{},t.date || "日付未定"))) : "該当する大会がありません。"));
      return;
    }
    const labels = stateText;
    const schedule = h("div",{class:"kh-schedule"});
    // 大会の一覧: 名前で探す・状態で絞る・並べ替え(既定は受付中→受付前→終了の順)
    const LSORTS = [["", "標準（受付中を優先）"], ["date_desc", "大会日が新しい順"], ["date_asc", "大会日が古い順"], ["deadline", "締切が近い順"],
      ["name", "大会名の順"], ["entries", "出場が多い順"]];
    const listBox = h("div", {});
    const renderTl = () => {
      const q = S.lq.trim();
      let items = d.items.filter(t => (S.lstate === "all" || t.state === S.lstate) && (!q || String(t.name || "").indexOf(q) >= 0));
      const by = {
        date_desc: (a, b) => String(b.date || "").localeCompare(String(a.date || "")),
        date_asc: (a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")),
        deadline: (a, b) => String(a.deadline || "9999").localeCompare(String(b.deadline || "9999")),
        name: (a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ja"),
        entries: (a, b) => (b.entries || 0) - (a.entries || 0),
      }[S.lsort];
      if (by) items = items.slice().sort(by);
      S.main.querySelector(".kh-all").textContent = q ? "検索結果" : "大会の一覧";
      if (q) schedule.replaceChildren(); else calendar(schedule, items, desk);
      listBox.textContent = "";
      const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear() - 1);
      const old = items.filter(t => t.state === "closed" && t.date && new Date(t.date + "T00:00:00") < cutoff);
      const recent = items.filter(t => !old.includes(t));
      const row = t => h("a", { class: "ed-tl__row", href: tournamentHref(t,desk) },
          h("span", { class: "ed-tl__name" }, t.name || "(名前なし)"),
          h("span", { class: "ed-tl__meta" },
            t.date ? h("time", { datetime: t.date }, jpDate(t.date, true)) : h("span", {}, "日付未定"),
            h("span", { class: "ed-state ed-state--" + t.state }, labels[t.state]),
            t.state !== "closed" && (t.deadline || t.state === "open")
              ? h("span", { class: "ed-tl__deadline" },
                t.deadline ? ["締切 ", h("time", { datetime: t.deadline }, jpDate(t.deadline, true))] : "締切未設定",
                t.state === "open" && leftLabel(t.days_left) ? h("b", {}, leftLabel(t.days_left)) : null)
              : null),
          h("span", { class: "ed-tl__count" }, "出場確定 ", h("b", { class: "ed-num" }, t.entries), "枠",
            h("span", {}, t.teams + "団体")));
      const years = [...new Set(old.map(t => Number(t.date.slice(0,4)) - (Number(t.date.slice(5,7)) < 4 ? 1 : 0)))].sort((a,b)=>b-a);
      listBox.append(items.length
        ? h("div", { class: "ed-tl" }, recent.map(row), years.map(y => h("details", { class: "ed-archive ed-fold", open: !!q }, h("summary", {}, y + "年度の大会（" + old.filter(t => Number(t.date.slice(0,4)) - (Number(t.date.slice(5,7)) < 4 ? 1 : 0) === y).length + "件）"), old.filter(t => Number(t.date.slice(0,4)) - (Number(t.date.slice(5,7)) < 4 ? 1 : 0) === y).map(row))))
        : h("div", { class: "ed-tl" }, h("p", { class: "ed-empty" }, d.items.length ? "条件に合う大会は見つかりません。" : (isFull() ? "まだ大会がありません。大会は「申込集計」モードでつくります。" : "まだ大会がありません。「大会をつくる」から始めてください。"))));
    };
    const count = (st) => d.items.filter(t => st === "all" || t.state === st).length;
    const chip = (v, label) => { const b = h("button", { class: "ed-chip", type: "button", "aria-pressed": String(S.lstate === v),
      onclick: () => { S.lstate = v; showList.chips.forEach(c => c.setAttribute("aria-pressed", String(c.dataset.v === v))); renderTl(); } }, label, h("b", { class: "ed-num" }, count(v))); b.dataset.v = v; return b; };
    showList.chips = [chip("all", "すべて"), chip("open", "受付中"), chip("before", "受付前"), chip("closed", "終了")];
    S.main.textContent = "";
    // 素の append は null を「null」という文字にするので、出さない部品は先に外す(大会が1件以下のとき)
    S.main.append(...[
      h("div", { class: "ed-head" }, h("h1", {}, desk ? "申込受付" : "大会一覧"),
        h("div", {class:"ed-filters"},
          h("a", {class:"ed-btn",href:"/admin/historical-results.html?queue=1"}, "未照合の選手"),
          isFull() ? null : h("button", { class: "ed-btn ed-btn--main", type: "button", onclick: () => app().fromList("newTournament") }, "大会をつくる"))),
      d.items.length > 1 ? h("div", { class: "ed-tools" },
        h("div", { class: "ed-find" }, h("input", { class: "ed-search", type: "search", value: S.lq, placeholder: "大会名で探す", "aria-label": "大会を探す",
          oninput: (e) => { S.lq = e.target.value; renderTl(); } })),
        h("div", { class: "ed-filters" },
          h("div", { class: "ed-options", role: "group", "aria-label": "大会の受付状況" }, showList.chips),
          h("label", { class: "ed-sel" }, h("span", {}, "並び順"),
            h("select", { "aria-label": "大会の並び順", onchange: (e) => { S.lsort = e.target.value; renderTl(); } },
              LSORTS.map(o => h("option", { value: o[0], selected: S.lsort === o[0] ? "" : null }, o[1])))))) : null,
      schedule, h("h2",{class:"kh-all"},S.lq ? "検索結果" : "大会の一覧"), listBox].filter(Boolean));
    renderTl();
  }

  // ── 大会運営モード(ベータ版): 大会のページ。組合せはJSONの取り込みで入れる ──
  async function showFullTournament(tid) {
    S.view = "tour"; S.tid = tid; currentCup = tid;
    frame("tour", h("p", { class: "ed-loading" }, "大会を読み込んでいます…"));
    let t = null;
    try { t = await api().get("/api/tournaments/" + encodeURIComponent(tid)); } catch (_) {}
    if (S.view !== "tour" || S.tid !== tid) return;
    if (!t || t.error || !t.id) {
      S.main.textContent = "";
      S.main.append(failBox(t && t.error ? t.error : "大会を読み込めませんでした。", () => showFullTournament(tid)));
      return;
    }
    const note = h("p", { class: "ed-sub", role: "status", style: "margin:10px 0 0;white-space:pre-wrap" });
    const area = h("textarea", { class: "ed-json", rows: "8", spellcheck: "false", placeholder: '組合せのJSONを貼り付けるか、下のボタンでファイルを選びます。\n形式: tabletennis-bracket-v1(完成した表)/ tabletennis-seed-list-v1(選手リスト)/ tabletennis-tournament-v1(複数種目)', "aria-label": "組合せのJSON" });
    const file = h("input", { type: "file", accept: ".json,application/json", class: "ed-file", "aria-label": "JSONファイルを選ぶ" });
    file.addEventListener("change", () => {
      const f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 5 * 1024 * 1024) { note.textContent = "ファイルが大きすぎます(5MBまで)。"; return; }
      const rd = new FileReader();
      rd.onload = () => { area.value = String(rd.result || ""); note.textContent = f.name + " を読み込みました。内容を確かめて「取り込む」を押してください。"; };
      rd.readAsText(f, "utf-8");
    });
    const force = h("input", { type: "checkbox", id: "edForce" });
    const go = h("button", { class: "ed-btn ed-btn--main", type: "button" }, "取り込む");
    go.addEventListener("click", async () => {
      let obj = null;
      try { obj = JSON.parse(area.value); } catch (e) { note.textContent = "JSONとして読めません: " + String(e.message || e).slice(0, 120); return; }
      if (!obj || typeof obj !== "object") { note.textContent = "JSONの中身が空です。"; return; }
      if (force.checked) obj.force = true;
      go.disabled = true; note.textContent = "組合せを確かめています…";
      const res = await root.BracketImport.run(tid, obj);
      go.disabled = false;
      if (doc.activeElement === doc.body) go.focus();   // 押せない間に外れたキーボードの位置を戻す
      if (!res) { note.textContent = "取り込みをやめました。何も変わっていません。"; return; }
      if (res.error) { note.textContent = "取り込めませんでした: " + res.error; return; }
      const counts = (r) => root.BracketImport.countsText(r.entry_counts);
      const parts = Array.isArray(res.imported) ? res.imported.map(r => (r.event || "") + (r.skipped ? "（取込対象外・変更なし）" : r.error ? "(失敗: " + r.error + ")" : counts(r))) : [(obj.event || "") + counts(res)];
      note.textContent = parts.length > 1 ? "取り込みました\n" + parts.join("\n") : "取り込みました: " + parts[0];
      toast("組合せを取り込みました", "ok");
    });
    S.main.textContent = "";
    S.main.append(
      h("div", { class: "ed-head" }, h("div", {},
        h("h1", {}, t.name || "(名前なし)"),
        h("div", { class: "ed-head__meta" }, [t.date ? jpDate(t.date, true) : "", t.venue].filter(Boolean).join("・")),
        h("div",{class:"kh-path"},h("a",{href:"#home/"+encodeURIComponent(t.id)},"大会ホーム"),
          h("a",{href:"#reception"},"大会を切替"),h("a",{href:"#statistics/"+encodeURIComponent(t.id)},"申込統計")),
        root.KTTARecordHistory?.create("tournament", t.id)),
        historicalResultsLink(t)),
      h("section", { class: "ed-card" },
        h("h2", {}, "組合せを取り込む(JSON)"),
        h("p", { class: "ed-sub", style: "margin:4px 0 10px" }, "組合せは、作ったJSONをここから取り込みます。取り込むと、その種目のトーナメント表が入れ替わります。申込は消えません。申込のある大会では、取り込む前に、組合せの人がどの申込かを一覧で確かめます。"),
        area,
        h("div", { class: "ed-btns", style: "margin-top:10px;align-items:center" }, file,
          app().session?.owner ? h("label", { class: "ed-check" }, force, " 結果入力済みの種目でも取り込む") : null),
        h("div", { class: "ed-btns", style: "margin-top:10px" }, go),
        note),
      branchCard(t),
      reviewCard(t),
      h("section", { class: "ed-card" },
        h("h2", {}, "試合を進める・見せる"),
        h("div", { class: "ed-btns" },
          h("a", { class: "ed-btn", href: "#operations/" + encodeURIComponent(t.id) }, "進行(台の割り当て・結果入力)"),
          h("a", { class: "ed-btn", href: "/viewer/live/?t=" + encodeURIComponent(t.id), target: "_blank", rel: "noopener" }, "観戦画面を開く"))),
      h("section", { class: "ed-card" },
        h("h2", {}, "申込のこと"),
        h("p", { class: "ed-sub", style: "margin:4px 0 0" }, "申込フォームの作成・公開、申込の確認、名簿づくりは「申込集計」モードで行います(右上の切替から)。")));
  }

  // 取込で勝者を確定できなかった対戦(要確認・手動推奨)。運営が、どちらが勝ったか(分かればセット数・棄権)を選んで確定する。
  // 確定するまで勝敗に入らない。確定は押す前に確認を出し、誰がいつ確定したかを残す。取り消せる。
  function reviewCard(t) {
    const box = h("div", {}, h("p", { class: "ed-sub" }, "読み込み中…"));
    const base = "/api/tournaments/" + encodeURIComponent(t.id) + "/review-matches";
    const opCode = () => { try { return (app().ownerOperator && app().ownerOperator()) || ""; } catch (_) { return ""; } };
    const when = (iso) => { try { return new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }); } catch (_) { return iso || ""; } };
    const pend = (x) => {
      const name = "rv-" + x.id;
      const r1 = h("input", { type: "radio", name, value: "1" }), r2 = h("input", { type: "radio", name, value: "2" });
      const ws = h("input", { class: "ed-search", type: "number", min: "0", max: "9", inputmode: "numeric", "aria-label": "勝った側のセット数", style: "max-width:84px" });
      const ls = h("input", { class: "ed-search", type: "number", min: "0", max: "9", inputmode: "numeric", "aria-label": "負けた側のセット数", style: "max-width:84px" });
      const wo = h("input", { type: "checkbox" });
      const g = x.guess;
      const go = h("button", { class: "ed-btn ed-btn--main", type: "button" }, "この内容で確定する");
      go.addEventListener("click", async () => {
        const slot = r1.checked ? 1 : r2.checked ? 2 : 0;
        if (!slot) return toast("どちらが勝ったかを選んでください", "err");
        const wname = slot === 1 ? x.p1 : x.p2, lname = slot === 1 ? x.p2 : x.p1;
        const sc = (ws.value !== "" || ls.value !== "") ? ("　セット " + (ws.value || "?") + "-" + (ls.value || "?")) : "　セット数なし";
        if (!root.confirm(x.event + " " + x.round + "\n" + wname + " の勝ち、" + lname + " の負け" + (wo.checked ? "(" + lname + " は棄権・不戦勝)" : sc) + "\n\n確定すると、選手の勝敗と履歴に入ります。取り消すこともできます。確定しますか？")) return;
        go.disabled = true;
        const res = await api().post(base + "/" + encodeURIComponent(x.id) + "/resolve", { winner_slot: slot, winner_sets: wo.checked ? "" : ws.value, loser_sets: wo.checked ? "" : ls.value, walkover: wo.checked, operator: opCode() });
        go.disabled = false;
        if (res && res.ok) { toast("確定しました", "ok"); load(); } else toast((res && res.error) || "確定できませんでした", "err");
      });
      return h("div", { class: "ed-rv" },
        h("div", { class: "ed-rv__t" }, x.event + "　" + x.round + (x.match_label ? "(" + x.match_label + ")" : "")),
        h("div", { class: "ed-sub" }, x.note ? "確認が必要な理由: " + x.note : "確認が必要な対戦です。"),
        g ? h("div", { class: "ed-sub" }, "読み取りの候補(確定ではありません): " + g.winner + " の勝ち" + (g.walkover ? "(棄権)" : g.winner_sets != null ? " " + g.winner_sets + "-" + g.loser_sets : "")) : null,
        h("div", { class: "ed-rv__pick" },
          h("label", { class: "ed-check" }, r1, " " + x.p1 + "(" + x.p1_team + ")が勝ち"),
          h("label", { class: "ed-check" }, r2, " " + x.p2 + "(" + x.p2_team + ")が勝ち")),
        h("div", { class: "ed-btns", style: "align-items:center" }, h("span", {}, "セット数(分かれば)"), ws, h("span", {}, "-"), ls,
          h("label", { class: "ed-check" }, wo, " 棄権(相手の不戦勝)")),
        h("div", { class: "ed-btns", style: "margin-top:8px" }, go));
    };
    const done = (x) => {
      const undo = h("button", { class: "ed-btn ed-btn--quiet", type: "button" }, "取り消す");
      undo.addEventListener("click", async () => {
        if (!root.confirm(x.event + " " + x.round + "\n" + x.p1 + " 対 " + x.p2 + "\nこの確定を取り消して、「要確認」に戻しますか？(勝敗と履歴から外れます)")) return;
        const res = await api().post(base + "/" + encodeURIComponent(x.id) + "/undo", { operator: opCode() });
        if (res && res.ok) { toast("取り消しました", "ok"); load(); } else toast((res && res.error) || "取り消せませんでした", "err");
      });
      return h("div", { class: "ed-rv ed-rv--done" },
        h("div", { class: "ed-rv__t" }, x.event + "　" + x.round),
        h("div", {}, x.winner + " の勝ち(" + (x.p1 === x.winner ? x.p2 : x.p1) + " は" + (x.walkover ? "棄権" : "負け") + ")" + (!x.walkover && (x.winner_sets || x.loser_sets) ? "　" + x.winner_sets + "-" + x.loser_sets : "")),
        h("div", { class: "ed-sub" }, "確定した人: " + (x.by || "不明") + "　" + when(x.at)), undo);
    };
    async function load() {
      const d = await api().get(base).catch(() => null);
      box.textContent = "";
      if (!d || d.error) { box.append(h("p", { class: "ed-sub" }, (d && d.error) || "読み込めませんでした。")); return; }
      const p = d.items.filter(x => x.state === "pending"), r = d.items.filter(x => x.state === "resolved");
      if (!d.items.length) { box.append(h("p", { class: "ed-sub" }, "要確認の対戦はありません。")); return; }
      box.append(h("p", { class: "ed-sub", style: "font-weight:700" }, "確定待ち " + p.length + " 件(勝敗には、まだ入っていません)"), ...p.map(pend));
      if (r.length) box.append(h("p", { class: "ed-sub", style: "font-weight:700;margin-top:14px" }, "確定済み " + r.length + " 件"), ...r.map(done));
    }
    load();
    return h("section", { class: "ed-card" },
      h("h2", {}, "要確認の対戦(手動推奨)"),
      h("p", { class: "ed-sub", style: "margin:4px 0 10px" }, "取り込みで、勝者を確定できなかった対戦です。どちらが勝ったか(分かればセット数・棄権)を選んで確定します。確定するまで、選手の勝敗と履歴には入りません。"),
      box);
  }

  // この大会に出た選手の支部を、1つにそろえる(オーナー限定)。プレビュー → 適用。適用の直前に自動でバックアップ。
  // 変えるのは支部だけ。所属(学校名・クラブ名)は変えない。
  function branchCard(t) {
    const input = h("input", { class: "ed-search", type: "text", value: "釧路", maxlength: "20", "aria-label": "そろえる支部", style: "max-width:140px" });
    const over = h("input", { type: "checkbox" });
    const go = h("button", { class: "ed-btn", type: "button" }, "変更内容を確かめる");
    go.addEventListener("click", async () => {
      const branch = input.value.trim();
      if (!branch) return toast("支部を入力してください", "err");
      if (!(await app().ensureOwner())) return;
      const body = (dry) => ({ branch, overwrite: over.checked, dry_run: dry });
      const url = "/api/tournaments/" + encodeURIComponent(t.id) + "/players-branch";
      let pre = null;
      try { pre = (await app().ownerFetch(url, { method: "POST", body: body(true) })).json; } catch (_) {}
      if (!pre || pre.error) return toast((pre && pre.error) || "確かめられませんでした", "err");
      const note = "出場者 " + pre.total + " 名のうち、すでに「" + branch + "」の人 " + pre.already_same + " 名"
        + (pre.kept_other ? "、別の支部が入っていて今回は変えない人 " + pre.kept_other + " 名(上書きにチェックを付けると変わります)" : "") + "。";
      app().previewBulk({
        title: "出場者の支部を「" + branch + "」にそろえる(確認)",
        intro: note + " 変えるのは支部だけで、所属(学校名・クラブ名)は変わりません。",
        count: pre.changes.length, headers: ["氏名", "所属", "いまの支部", "変更後"],
        rows: pre.changes.map(c => [c.name, c.team, c.from, c.to]),
        applyLabel: "支部を変更する",
        onApply: async () => {
          const r = (await app().ownerFetch(url, { method: "POST", body: body(false) })).json || {};
          if (r.error) throw new Error(r.error);
          app().showBulkResult({ title: "支部をそろえました", summary: (r.updated || 0) + "名の支部を「" + branch + "」にしました。",
            check: "大会運営の「選手DB」で、この大会の選手の支部を確かめてください。", backup: r.backup });
        } });
    });
    return h("section", { class: "ed-card" },
      h("h2", {}, "出場者の支部をまとめて指定"),
      h("p", { class: "ed-sub", style: "margin:4px 0 10px" }, "この大会に出た選手の支部を、指定した1つにそろえます(オーナーのみ)。先に変更内容を確かめてから適用します。所属(学校名)は変えません。"),
      h("div", { class: "ed-btns", style: "align-items:center" }, h("span", {}, "支部"), input,
        h("label", { class: "ed-check" }, over, " 別の支部が入っている人も書き換える")),
      h("div", { class: "ed-btns", style: "margin-top:10px" }, go));
  }

  // ── その他(既存の画面への入口) ──
  function showMore() {
    S.view = "more";
    const go = (tab) => () => { leaveTo(tab); };
    const item = (title, note, fn) => h("button", { class: "ed-more__row", type: "button", onclick: fn }, h("b", {}, title), h("span", {}, note));
    const s = app().session;
    const pubItems = [item("観戦トライアル", "プレゼン専用の管理者画面・観戦者画面", go("spectator-trial")),
      item("選手名鑑の運営プレビュー", "運営アカウントで選手の戦績を確認する", () => window.open("/viewer#search", "_blank", "noopener"))]
      .concat(s && s.owner ? [item("選手名鑑の公開履歴", "過去の公開・停止履歴を確認する", () => app().openPublicPlayersPanel())] : []);
    // 管理設定(メール送信のテスト・公開URL・ロゴ・印鑑)。オーナーだけに出す
    const setItems = s && s.owner ? [item("管理設定", "メール送信のテスト・公開URL・ロゴ・印鑑", () => app().openSettings())] : [];
    const items = isFull()
      ? pubItems.concat(setItems).concat([item("システム管理（オーナー）", "バックアップ・運営アカウント・選手登録台帳との統合", () => app().openOwnerPanel())])
      : pubItems.concat(setItems).concat([
        item("選手の名寄せ", "選手データベースで、同じ人の登録をまとめる・所属を整える", go("players")),
        item("データの書き出し・取り込み", "Excel・CSVの書き出しと、名簿の取り込み", go("import")),
        item("外部の申込フォーム", "他団体・外部大会の申込フォームへのリンク一覧", go("external-forms")),
        item("以前の申込一覧", "これまでの申込一覧の画面", go("entries")),
        item("システム管理（オーナー）", "バックアップ・運営アカウント・選手登録台帳との統合", () => app().openOwnerPanel())]);
    items.unshift(...[
      ["大会一覧","#list"],["申込受付","#reception"],["申込統計","#statistics"],["選手DB","#players"],["チームDB","#teams"],
      [isFull()?"大会進行（試験中）":"台の割り当て（試験中）","#operations"],["過去結果","/admin/historical-results.html?queue=1"],["くしろリーグ","#league"],
      ...(isFull() ? [["監督・申請","#coaches"],["観戦画面","/viewer/live/"]] : []),
    ].map(([name,href])=>h("a",{class:"ed-more__row",href},h("b",{},name),h("span",{},"›"))));
    frame("more", [
      app().buildModeSwitch?.(),
      h("div", { class: "ed-head" }, h("h1", {}, "その他")),
      s ? h("div", { class: "ed-account" },
        h("span", {}, "ログイン中: ", h("b", {}, s.label), "（" + s.role + "）"),
        h("span", { class: "ed-btns" }, loginSettings(),
          h("button", { class: "ed-btn", type: "button", onclick: () => app().logout() }, "ログアウト"))) : null,
      h("div", { class: "ed-more" }, items),
    ]);
  }

  function showSpectatorTrial() {
    S.view = "spectator-trial";
    const base = "https://ktta-platform-trial.sakusaku-pate.workers.dev";
    const link = (title, note, path) => h("a", { class: "ed-more__row", href: base + path, target: "_blank", rel: "noopener noreferrer", style: "text-decoration:none" },
      h("b", {}, title), h("span", {}, note));
    frame("spectator-trial", [
      h("div", { class: "ed-head" }, h("div", {},
        h("h1", {}, "観戦トライアル"),
        h("p", { className: "ed-sub" }, "プレゼン専用・架空大会。本番の大会データには反映されません。"))),
      h("div", { class: "ed-more" },
        h("form", { action: "/api/auth/demo-launch", method: "post", target: "_blank", rel: "noopener" },
          h("button", { className: "ed-more__row", type: "submit", style: "width:100%;text-align:left" },
            h("b", {}, "管理者画面を開く"), h("span", {}, "本番のログインを使います（別タブ）"))),
        link("観戦者画面を開く", "ログイン不要（別タブで開きます）", "/viewer/live/")),
    ]);
  }

  // 既存のタブへ移る。上に「受付へ戻る」を出す
  function leaveTo(tab) {
    hide();
    location.hash = tab;
  }
  function hide(type) {
    doc.documentElement.classList.remove("desk-on");
    S.view = "";
    if (isFull() || type === "players" || type === "teams" || type === "operations") {
      // 大会運営モード(ベータ版): 既存の画面(進行・選手DB・監督)も、上は新しいヘッダー(協会サイト調)に揃える
      if (S.backBar) { S.backBar.remove(); S.backBar = null; }
      ensureRoot();
      S.root.textContent = "";
      S.root.append(top(type || ""));
      doc.documentElement.classList.add("desk-head-only");
      return;
    }
    doc.documentElement.classList.remove("desk-head-only");
    if (!S.backBar) {
      const last = S.tid || store.get("ktta.desk.last");
      S.backBar = h("div", { class: "ed-backbar" },
        h("a", { href: last ? "#desk/" + last : "#list" }, "← 受付へ戻る"),
        h("span", {}, "申込集計モードの補助画面です"));
      doc.body.insertBefore(S.backBar, doc.body.firstChild);
    }
  }

  // ── 受付 ──
  let deskRequest;
  const deskUrl = tid => "/api/tournaments/" + encodeURIComponent(tid) + "/desk";
  async function showDesk(tid, keep, options={}) {
    const request = deskRequest = Symbol();
    S.view = "desk";
    if (S.tid !== tid || S.data?.tournament.id !== tid) { closeDrawer(true); S.q = ""; S.only = "all"; S.sort = ""; S.dir = 1; S.ev = ""; S.picked = ""; S.data = null; }
    currentCup = tid;
    if (options.warn) { S.only="warn"; S.q=""; S.ev=""; }
    S.tid = tid;
    store.set("ktta.desk.last", tid);
    const scrollY = keep ? root.scrollY : 0;
    if (!keep || !S.data) frame("desk", h("p", { class: "ed-loading" }, "申込を読み込んでいます…"));
    let d = null;
    try { d = await api().get(deskUrl(tid) + "?view=summary"); } catch (_) {}
    if (deskRequest !== request || S.view !== "desk" || S.tid !== tid) return;
    if (!d || d.error || !d.tournament) {
      closeDrawer(true);
      frame("desk", failBox(d && d.error ? d.error : "申込を読み込めませんでした。", () => showDesk(tid)));
      return;
    }
    const names = d.events.map(e => e.name);
    d.events.forEach(e => { e.short = shortEventName(e.name, names); });
    S.data = d;
    renderDesk();
    if (options.restore) root.scrollTo(0,options.restore.y);
    if (options.sid) {
      const row=d.rows.find(r=>r.submission_id===options.sid);
      if (!row) return toast("申込が見つかりません。最新の台帳を確認してください。","err");
      S.picked=options.sid;
      if (isPC()) markPicked();
      await loadDrawer(row);
      if (options.restore && S.drawer && S.picked===options.sid) S.drawer.body.scrollTop=options.restore.top;
      return;
    }
    if (keep) root.scrollTo(0, scrollY);
    if (S.drawer) {
      const cur = d.rows.find(x => x.submission_id === S.picked);
      if (cur) return loadDrawer(cur);
      closeDrawer(true);
    }
  }

  function tournamentObj() {
    const t = S.data.tournament;
    const full = ((app().state && app().state.tournaments) || []).find(x => x.id === t.id);
    return full || { id: t.id, name: t.name, date: t.date };
  }
  async function fullTournament() {
    const t = S.data.tournament;
    try { const f = await api().get("/api/tournaments/" + encodeURIComponent(t.id)); if (f && !f.error) return f; } catch (_) {}
    return tournamentObj();
  }
  function entryUrl() { return app().publicOrigin() + "/entry/" + S.data.tournament.id; }
  async function copyUrl() {
    try { await root.navigator.clipboard.writeText(entryUrl()); toast("申込ページのURLをコピーしました", "ok"); }
    catch (_) { root.prompt("申込ページのURL", entryUrl()); }
  }
  async function openForm() { app().openEntryFormGenerator(await fullTournament()); }
  const reload = () => showDesk(S.tid, true);

  function visible() {
    const q = S.q.trim();
    const rows = S.data.rows.filter(r => {
      if (S.ev && !((r.by_event && r.by_event[S.ev]) > 0)) return false;
      if (S.only === "warn" && !r.issues.length) return false;
      if (S.only === "mail_recovery" && !r.issues.some(i => i.type === "mail_recovery")) return false;
      if (S.only === "name_difference" && !r.name_difference_count) return false;
      if (["web", "excel", "manual"].includes(S.only) && r.route !== S.only) return false;
      if (!q) return true;
      const hay = [r.team_name, r.contact_name].concat(r.players.map(p => p.label + " " + p.kana)).join(" ");
      return hay.indexOf(q) >= 0;
    });
    // 並べ替え(見出しを押す / 並び順の選択)。同じ値のときは団体名の順を保つ
    if (S.sort) {
      const key = (r) => S.sort === "name" ? r.team_name : S.sort === "entries" ? r.entries : S.sort === "received" ? (r.received_at || "")
        : S.sort === "issues" ? r.issues.length : S.sort.indexOf("ev:") === 0 ? ((r.by_event && r.by_event[S.sort.slice(3)]) || 0) : 0;
      rows.sort((a, b) => {
        const x = key(a), y = key(b);
        const c = typeof x === "number" ? x - y : String(x).localeCompare(String(y), "ja");
        return (c * S.dir) || String(a.team_name).localeCompare(String(b.team_name), "ja");
      });
    }
    return rows;
  }
  // 見出しを押したときの並べ替え(同じ見出しをもう一度押すと逆順、3回目で元の順)
  const sortMark = (k) => S.sort === k ? (S.dir === 1 ? " ▲" : " ▼") : "";
  const sortAria = (k) => S.sort === k ? (S.dir === 1 ? "ascending" : "descending") : "none";
  function sortBy(key) {
    const first = (key === "name") ? 1 : -1;   // 最初に押したときの向き(団体名は昇順、人数・日付は多い/新しい順)
    if (S.sort === key) { if (S.dir === first) S.dir = -first; else { S.sort = ""; S.dir = 1; } } else { S.sort = key; S.dir = first; }
    renderDesk();
    [...doc.querySelectorAll(".ed-sortable button")].find(b=>b.dataset.sort===key)?.focus({preventScroll:true});
  }
  const SORTS = [["", "団体名の順"], ["name", "団体名"], ["entries", "出場確定数の多い順"], ["received", "受付の新しい順"], ["issues", "要確認の多い順"]];
  const tagOf = (i) => h("span", { class: "ed-tag " + (i.type === "dup" ? "ed-tag--dup" : "ed-tag--warn") }, i.title);

  function headBox() {
    const t = S.data.tournament;
    const st = { open: ["受付中", ""], before: ["受付前", " ed-state--before"], closed: ["受付終了", " ed-state--closed"] }[t.state] || ["", ""];
    const l = t.state === "open" ? leftLabel(t.days_left) : "";
    return h("div", { class: "ed-head" },
      h("div", {},
        h("h1", {}, t.name, st[0] ? h("span", { class: "ed-state" + st[1] }, st[0]) : null),
        h("div", { class: "ed-head__meta" },
          [t.date ? jpDate(t.date, true) : "", t.venue, t.deadline ? "締切 " + jpDate(t.deadline, true) : "締切 未設定"].filter(Boolean).join("・"),
          l ? " " : "", l ? h("b", {}, l) : null),
        root.KTTARecordHistory?.create("tournament", t.id)),
      historicalResultsLink(t));
  }

  // 申込の流れ(準備→受付中→締切後)ごとの区切り。いまの段階(大会の状態)を濃く出す
  function phase(n, title, note, now, kids, open = now) {
    return h("details", { class: "ed-phase ed-fold" + (now ? " is-now" : ""), "aria-label": title, open },
      h("summary", { class: "ed-phase__head", "aria-current": now ? "step" : "false" }, h("span", { class: "ed-phase__n" }, String(n)), h("h2", {}, title),
        note ? h("span", { class: "ed-phase__note" }, note) : null, now ? h("span", { class: "ed-phase__now" }, "現在の工程") : null),
      kids);
  }
  function prepButtons() {
    return h("div", { class: "ed-btns" },
      h("button", { class: "ed-btn ed-btn--main", type: "button", onclick: copyUrl }, "申込URLをコピー"),
      h("button", { class: "ed-btn", type: "button", onclick: openForm }, "フォーム設定"));
  }
  // 締め切ったあと: 出力(主ボタン)と、確認・整理(控えめ)を分ける
  function closeButtons() {
    const t = tournamentObj();
    return [
      h("div", { class: "ed-btns" },
        h("button", { class: "ed-btn ed-btn--main", type: "button", onclick: () => app().downloadAggregation(t) }, "集計表をExcelで保存"),
        h("button", { class: "ed-btn ed-btn--main", type: "button",
          onclick: () => app().openAuthedHtmlWindow("/api/tournaments/" + t.id + "/reception.html", KTTAFiles.title("受付名簿", t)) }, "名簿を印刷"),
        h("button", { class: "ed-btn", type: "button",
          onclick: () => app().downloadAuthedFile("/api/tournaments/" + t.id + "/reception.xlsx", KTTAFiles.file("受付名簿", t, "xlsx")) }, "名簿をExcelで保存"),
        h("button", { class: "ed-btn ed-btn--main", type: "button",
          onclick: () => app().openAuthedHtmlWindow("/api/tournaments/" + t.id + "/receipt-print.html", KTTAFiles.title("領収書", t)) }, "領収書を印刷")),
      h("div", { class: "ed-btns ed-btns--sub" },
        h("button", { class: "ed-btn", type: "button", onclick: () => app().openPlayerMatch(t) }, "選手DBと照合・連携")),
    ];
  }

  function renderDesk() {
    if (!deskViewport) {
      // CSS と同じ境界で一覧だけを切り替え、検索欄や詳細は作り直さない。
      deskViewport = root.matchMedia("(min-width: 960px)");
      deskViewport.addEventListener("change", () => {
        if (S.view !== "desk" || !S.listBox?.isConnected) return;
        renderList();
        const box = S.drawer?.box;
        if (!box) return;
        if (isPC()) {
          box.removeAttribute("aria-modal");
        } else {
          box.setAttribute("aria-modal", "true");
          if (!sheetClose && !box.contains(doc.activeElement)) box.querySelector(".ed-drawer__x").focus({ preventScroll: true });
        }
      });
    }
    const d = S.data;
    const recoveryCount = d.rows.filter(r => r.issues.some(i => i.type === "mail_recovery")).length;
    const differenceCount = d.rows.filter(r => r.name_difference_count).length;
    if (!recoveryCount && S.only === "mail_recovery") S.only = "all";
    const routeN = (k) => d.rows.filter(r => r.route === k).length;
    const chip = (v, label, n, extra) => h("button", { class: "ed-chip" + (extra || ""), type: "button", "aria-pressed": String(S.only === v),
      onclick: () => {
        S.only = v;
        renderDesk();
        // 絞り込みで受付欄を描き直しても、次のキー操作を選択位置から続けられるようにする。
        S.main.querySelector(".ed-options [aria-pressed=true]")?.focus({ preventScroll: true });
      } }, label, h("b", { class: "ed-num" }, n));
    const chips = [chip("all", "すべて", d.rows.length), chip("warn", "要確認", d.rows.filter(r => r.issues.length).length, " ed-chip--warn")];
    if (routeN("excel")) chips.push(chip("excel", "Excel取込", routeN("excel")));
    if (routeN("manual")) chips.push(chip("manual", "本部で入力", routeN("manual")));
    const search = h("input", { class: "ed-search", type: "search", value: S.q, placeholder: "団体名・氏名で探す", "aria-label": "申込を探す",
      oninput: (e) => { S.q = e.target.value; renderList(); } });
    listFocus = null;
    S.listBox = h("div", {
      onfocusin: (e) => { listFocus = e.target; },
      onfocusout: (e) => {
        // CSS が先に行を隠した場合も、画面幅の切替まで移動元を覚えておく。
        if (isPC() === renderedPC || (e.relatedTarget && e.relatedTarget !== doc.body)) listFocus = null;
      },
    });
    const st = d.tournament.state;
    frame("desk", [
      headBox(),
      h("nav", { class: "ed-alerts", "aria-label": "受付の確認事項" },
        h("button", { class: "ed-chip", type: "button", onclick: () => { S.only = "warn"; renderDesk(); } }, "要確認 " + d.rows.filter(r => r.issues.length).length + "件"),
        h("button", { class: "ed-chip", type: "button", "data-name-differences": "", "aria-pressed": String(S.only === "name_difference"), onclick: () => {
          S.only = S.only === "name_difference" ? "all" : "name_difference";
          S.q = ""; S.ev = "";
          renderDesk();
          doc.querySelector("[data-name-differences]")?.focus({ preventScroll: true });
        } }, "氏名の相違 " + differenceCount + "件"),
        h("button", { class: "ed-chip", type: "button", onclick: (e) => { const r = d.rows.find(r => (r.mail || []).some(m => m.state === "failed")); if (r) openSub(r.submission_id, e.currentTarget); } }, "メール送信失敗 " + d.rows.filter(r => (r.mail || []).some(m => m.state === "failed")).length + "件"),
        recoveryCount ? h("button", { class: "ed-chip", type: "button", "data-mail-recovery": "", "aria-pressed": String(S.only === "mail_recovery"), onclick: () => {
          S.only = S.only === "mail_recovery" ? "all" : "mail_recovery";
          renderDesk();
          doc.querySelector(".ed-alerts button[data-mail-recovery]")?.focus({ preventScroll: true });
        } }, "メール送信状況の照合 " + recoveryCount + "件") : null,
        h("span", { class: "ed-chip" }, "申込番号なし " + (d.unlinked || 0) + "件")),
      (d.tournament.kushiro || /(?:くしろ|釧路)リーグ/.test(d.tournament.name)) &&
        h("button", { type:"button", class:"ed-btn ed-btn--main", onclick: () => root.openKushiro(S.tid) }, "くしろリーグ　編成・結果"),
      phase(1, "準備", "申込フォームを用意して、URLを配る", st === "before", prepButtons()),
      phase(2, "受付中", "届いた申込を見て、要確認を直す", st === "open", [
        h("div", { class: "ed-tools" },
          h("div", { class: "ed-find" }, search, h("button", { class: "ed-btn", type: "button", onclick: addSheet }, "申込を追加")),
          h("div", { class: "ed-filters" },
            h("div", { class: "ed-options", role: "group", "aria-label": "申込の絞り込み" }, chips),
            h("label", { class: "ed-sel" }, h("span", {}, "種目"),
              h("select", { "aria-label": "種目で絞る", onchange: (e) => { S.ev = e.target.value; renderDesk(); } },
                h("option", { value: "" }, "すべての種目"),
                d.events.map(e => h("option", { value: e.name, selected: S.ev === e.name ? "" : null }, e.name)))),
            h("label", { class: "ed-sel" }, h("span", {}, "並び順"),
              h("select", { "aria-label": "並び順", onchange: (e) => { const v = e.target.value; S.sort = v; S.dir = (v === "name" || v === "") ? 1 : -1; renderDesk(); } },
                SORTS.map(o => h("option", { value: o[0], selected: S.sort === o[0] ? "" : null }, o[1])),
                S.sort.indexOf("ev:") === 0 ? h("option", { value: S.sort, selected: "" }, S.sort.slice(3) + "の多い順") : null)))),
        h("p", { class: "ed-flow" }, h("b", {}, "申込の流れ"), " 受付（申込が届く）→ 確認（要確認を直す）→ 出場確定（出場数に入る）"),
        d.unlinked ? h("p", { class: "ed-routes" }, "申込番号のない出場（取込や以前の画面で入れた分）が " + d.unlinked + " 件あります。合計には入っていますが、団体の行には出ません。") : null,
        S.listBox,
      ], st === "open" || S.only === "warn" || S.only === "mail_recovery" || S.only === "name_difference"),
      phase(3, "締切後", "集計と書類を出す", st === "closed", closeButtons()),
      backupCard(),
      app().session?.owner ? h("div", { class: "ed-foot" }, h("button", { class: "ed-link", type: "button", onclick: deletedSheet }, "削除した申込を見る（元に戻せます）")) : null,
    ]);
    renderList();
  }

  // ── この大会の申込のバックアップ(保存)と、保存した申込の読み込み(復元)。オーナーだけ ──
  // 保存: 復元用のJSONと、人が見るExcelの一覧を、ブラウザのダウンロードとして保存(サーバーには残さない)。
  // 読み込み: 先にプレビュー(新規/すでにある/内容が違う の件数)→「この内容で復元する」。直前に現在のDBの自動バックアップを取る。
  function backupCard() {
    const s = app().session;
    if (!(s && s.owner)) return null;
    const t = S.data.tournament;
    const base = "/api/tournaments/" + encodeURIComponent(t.id);
    const opCode = () => { try { return (app().ownerOperator && app().ownerOperator()) || ""; } catch (_) { return ""; } };
    const q = (extra) => "?operator=" + encodeURIComponent(opCode()) + (extra || "");
    const download = async (path, fb) => {
      const res = await api().request(base + path, { headers: app()._ownerHeaders(), credentials: "same-origin" });
      if (!res.ok) { let e = ""; try { e = (await res.json()).error; } catch (_) {} return { ok: false, error: e || ("HTTP " + res.status) }; }
      const blob = await res.blob(), url = URL.createObjectURL(blob), a = doc.createElement("a");
      a.href = url; a.download = KTTAFiles.fromResponse(res, fb); doc.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000);
      return { ok: true, name: a.download };
    };
    const saveBtn = h("button", { class: "ed-btn ed-btn--main", type: "button" }, "この大会の申込を保存する");
    saveBtn.addEventListener("click", async () => {
      if (!(await app().ensureOwner())) return;
      if (!root.confirm("この大会の申込を、このパソコンに保存します。\n\n個人情報(連絡先・氏名)を含みます。共有やコミットをしないでください。\n保存するのは、復元用のファイル(JSON)と、見るための一覧(Excel)の2つです。保存しますか？")) return;
      saveBtn.disabled = true;
      const j = await download("/entry-backup.json", KTTAFiles.file("申込バックアップ", t, "json", KTTAFiles.stamp()));
      if (!j.ok) { saveBtn.disabled = false; return toast("保存できませんでした: " + j.error, "err"); }
      await new Promise(r => setTimeout(r, 600));
      const x = await download("/entry-backup.xlsx", KTTAFiles.file("申込バックアップ", t, "xlsx", "一覧", KTTAFiles.stamp()));
      saveBtn.disabled = false;
      toast(x.ok ? "保存しました(復元用のファイルと、見るための一覧)" : "復元用のファイルを保存しました(一覧のExcelは、申込がまだ無いため作っていません)", "ok");
    });
    const file = h("input", { type: "file", accept: ".json,application/json", style: "display:none" });
    const loadBtn = h("button", { class: "ed-btn", type: "button" }, "保存した申込を読み込む");
    loadBtn.addEventListener("click", async () => { if (await app().ensureOwner()) file.click(); });
    file.addEventListener("change", async () => {
      const f = file.files && file.files[0]; file.value = "";
      if (!f) return;
      if (f.size > 40 * 1024 * 1024) return toast("ファイルが大きすぎます", "err");
      const text = await f.text();
      const res = await fetch(base + "/entry-restore/preview" + q(), { method: "POST", headers: { ...app()._ownerHeaders(), "Content-Type": "text/plain" }, body: text, credentials: "same-origin" });
      const p = await res.json().catch(() => ({}));
      if (!res.ok || p.error) return toast((p && p.error) || "読み込めませんでした", "err");
      restoreSheet(t, base, text, p, f.name);
    });
    const restoreSheet = (tour, b, text, p, fname) => {
      const cnt = p.counts, lab = { entry_submissions: "申込", entrants: "出場者", entry_changes: "変更履歴", deleted_submissions: "削除した申込の控え", submission_tokens: "申込番号の対応" };
      const rows = Object.keys(lab).map(k => cnt[k]).map((c, i) => h("tr", {}, h("th", { scope: "row" }, lab[Object.keys(lab)[i]]),
        h("td", {}, h("b", {}, String(c.new)), " 件"), h("td", {}, String(c.same + c.skipped) + " 件"), h("td", {}, String(c.differs) + " 件")));
      const other = h("input", { type: "checkbox" }), setting = h("input", { type: "checkbox" });
      const go = h("button", { class: "ed-btn ed-btn--main", type: "button" }, "この内容で復元する");
      const totalNew = Object.values(cnt).reduce((a, c) => a + c.new, 0);
      const sync = () => { go.disabled = (p.other_tournament && !other.checked); };
      other.addEventListener("change", sync);
      const result = h("div", {});
      go.addEventListener("click", async () => {
        if (!root.confirm("この内容で、保存した申込を読み込みます。\n\n新規に入る: " + totalNew + " 件(申込" + cnt.entry_submissions.new + "件)\nすでにあるものは、上書きしません。\n読み込みの直前に、いまのデータの自動バックアップを取ります。\n\n復元しますか？")) return;
        go.disabled = true;
        const res = await api().request(b + "/entry-restore" + q((p.other_tournament && other.checked ? "&allow_other=1" : "") + (setting.checked ? "&apply_settings=1" : "")),
          { method: "POST", headers: { ...app()._ownerHeaders(), "Content-Type": "text/plain" }, body: text, credentials: "same-origin" });
        const r = await res.json().catch(() => ({}));
        go.disabled = false;
        if (!res.ok || r.error) return toast((r && r.error) || "復元できませんでした", "err");
        result.textContent = "";
        result.append(h("p", { class: "ed-sub", style: "font-weight:700;color:var(--st-ink)" }, "復元しました: 新しく入った行 " + r.inserted + " 件" + (r.settings_applied && r.settings_applied.length ? "(大会の申込設定も戻しました)" : "")),
          h("p", { class: "ed-sub" }, "復元の直前の自動バックアップ: " + (r.backup || "(なし)")),
          h("p", { class: "ed-sub" }, "取り消すとき: 「その他」→「システム管理（オーナー）」→「バックアップ / 復元」で、この名前のバックアップを「復元」すると、復元する前の状態に戻ります(それ以降の変更も戻ります)。"));
        go.style.display = "none"; toast("復元しました", "ok"); reload();
      });
      sheet("保存した申込を読み込む(確認)", h("div", {},
        h("p", { class: "ed-sub", style: "margin:6px 0" }, "ファイル: " + fname + "　保存した大会: " + (p.backup_tournament.name || "") + (p.exported_at ? "　保存日時: " + new Date(p.exported_at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) : "")),
        p.other_tournament ? h("div", { class: "ed-warn", role: "alert" }, h("b", {}, "この大会のバックアップではありません。"), " 読み込み先は「" + p.target.name + "」で、ファイルは「" + (p.backup_tournament.name || "別の大会") + "」のものです。",
          h("label", { class: "ed-check" }, other, " 別の大会のファイルだと分かっていて、この大会へ読み込む")) : null,
        h("p", { class: "ed-sub", style: "margin:8px 0 4px" }, "まだ何も変わっていません。内容を確かめてから、「この内容で復元する」を押してください。"),
        h("table", { class: "ed-rtab" }, h("thead", {}, h("tr", {}, h("th", {}, ""), h("th", {}, "新規で入る"), h("th", {}, "すでにあるので飛ばす"), h("th", {}, "内容が違うので飛ばす"))), h("tbody", {}, rows)),
        p.differs.length ? h("details", { class: "ed-fold" }, h("summary", {}, "内容が違うもの(" + p.differs.length + "件・上書きしません)"),
          h("ul", { class: "ed-sub" }, p.differs.slice(0, 20).map(d => h("li", {}, d.table + " " + (d.label || d.id) + "(違う項目: " + d.fields.join("、") + ")")))) : null,
        p.warnings.length ? h("ul", { class: "ed-sub" }, p.warnings.map(w => h("li", {}, w))) : null,
        p.settings_differ.length ? h("label", { class: "ed-check" }, setting, " 大会の申込設定(" + p.settings_differ.length + "項目: 種目・参加費・項目など)も、保存した内容に戻す") : null,
        h("p", { class: "ed-sub" }, "個人情報を含みます。読み込んだあとのファイルも、共有やコミットをしないでください。同じファイルを2回読み込んでも、二重にはなりません。"),
        h("div", { class: "ed-btns", style: "margin-top:10px" }, go), result));
      sync();
    };
    return h("section", { class: "ed-card" },
      h("h2", {}, "この大会の申込のバックアップ"),
      h("p", { class: "ed-sub", style: "margin:4px 0 6px" }, "この大会の申込(申込・出場者・申込番号・変更履歴・削除した申込・申込の設定)を、このパソコンに保存します。復元するときは、保存したファイルを読み込みます(オーナーのみ)。"),
      h("p", { class: "ed-warn" }, h("b", {}, "個人情報を含みます。共有やコミットをしない。"), " ファイルはサーバーに残らず、ダウンロードとしてこのパソコンに保存されます。"),
      h("div", { class: "ed-btns", style: "margin-top:8px" }, saveBtn, loadBtn, file));
  }

  // 種目の性別の色分けのクラス(判定は shared/event-gender.js の共通関数。判定できない種目は無色)
  function gxClass(name) {
    const g = root.KTTAEventGender ? root.KTTAEventGender.of(name) : "";
    return g ? " ed-gx-" + g : "";
  }
  function count(r, ev) { return (r.by_event && r.by_event[ev]) || 0; }

  // ── まとめて操作(2段階): 選ぶ → 取り消す → 取り消し済みだけ削除できる ──
  const liveOf = (r) => r.players.filter(p => p.status !== "cancelled");
  const isCancelledRow = (r) => !liveOf(r).length;   // 生きている出場がない = 取り消し済み(削除できる)
  const selRows = () => S.data.rows.filter(r => S.sel.has(r.submission_id));
  function bulkBar(rows) {
    const chosen = selRows();
    const toCancel = chosen.filter(r => !isCancelledRow(r));
    const toDelete = chosen.filter(isCancelledRow);
    if (!chosen.length) {
      // 「全て選択」は「まとめて選ぶ」と同じ対象(いま表示中の申込)。左に置く
      const pickAll = () => { rows.forEach(r => S.sel.add(r.submission_id)); renderList(); };
      return rows.length ? h("div", { class: "ed-bulk ed-bulk--idle" },
        h("button", { class: "ed-btn", type: "button", onclick: pickAll }, "全て選択"),
        h("button", { class: "ed-link", type: "button", onclick: pickAll }, "表示中の申込をまとめて選ぶ")) : h("span", {});
    }
    return h("div", { class: "ed-bulk", role: "region", "aria-label": "選んだ申込をまとめて操作" },
      h("b", { class: "ed-bulk__n" }, chosen.length + "件を選択中"),
      h("div", { class: "ed-btns" },
        h("button", { class: "ed-btn ed-btn--quiet", type: "button", disabled: toCancel.length ? null : "", onclick: () => cancelMany(toCancel) },
          toCancel.length ? "取り消す(" + toCancel.length + "件)" : "取り消せる申込なし"),
        app().session?.owner ? h("button", { class: "ed-btn ed-btn--danger", type: "button", disabled: toDelete.length ? null : "", onclick: () => deleteMany(toDelete) },
          toDelete.length ? "削除する(" + toDelete.length + "件)" : "削除する") : null,
        h("button", { class: "ed-btn", type: "button", onclick: () => { S.sel.clear(); renderList(); } }, "選択をやめる")),
      app().session?.owner ? h("p", { class: "ed-sub ed-bulk__note" }, toDelete.length === chosen.length
        ? "選んだ申込は取り消し済みです。削除できます(削除前の内容は控えに残り、あとで戻せます)。"
        : "削除できるのは、先に取り消した申込だけです。" + (toDelete.length ? "いま選んだ中の取り消し済み " + toDelete.length + " 件だけが削除の対象になります。" : "")) : null);
  }
  const nameList = (rs) => rs.slice(0, 5).map(r => r.team_name || "(団体名なし)").join("、") + (rs.length > 5 ? " ほか" + (rs.length - 5) + "件" : "");
  // まとめて取り消し: 戻せる操作なので確認は出さず、すぐ取り消して「元に戻す」を出す
  async function cancelMany(rs) {
    const done = [];
    for (const r of rs) {
      const ids = liveOf(r).map(p => p.entrant_id);
      let res = null;
      try { res = await api().put("/api/submissions/" + r.submission_id, { entries: ids.map(id => ({ entrant_id: id, cancel: true })), reason: "運営がまとめて取り消し" }); } catch (_) {}
      if (res?.ok === true) done.push({ sid: r.submission_id, ids });
    }
    S.sel.clear();
    closeDrawer(true);
    await reload();
    if (done.length < rs.length) toast((rs.length - done.length) + "件は取消結果を確認できませんでした。一覧で確認してください", "err");
    if (!done.length) return;
    undoToast(done.length + "件の申込を取り消しました", async () => {
      let bad = 0;
      for (const d of done) {
        let r2 = null;
        try { r2 = await api().put("/api/submissions/" + d.sid, { entries: d.ids.map(id => ({ entrant_id: id, restore: true })), reason: "取り消しを元に戻した" }); } catch (_) {}
        if (r2?.ok !== true) bad++;
      }
      if (bad) { toast(bad + "件は戻せませんでした", "err"); return false; }
      reload();
    });
  }
  // まとめて削除: 元に戻せない操作として対象名入りの確認を出す。削除前の中身は申込ごとに控えへ残る(既存の控え・元に戻す機能)
  function deleteMany(rs) {
    confirmSheet(rs.length + "件の申込を削除します", nameList(rs) + " を台帳から削除します。削除前の内容は申込ごとに控えに残り、画面下の「削除した申込を見る」から元に戻せます。", "削除する", async () => {
      let ok = 0, ng = 0, why = "";
      for (const r of rs) {
        let res = null;
        try { res = await api().post("/api/submissions/" + r.submission_id + "/delete", { reason: "運営がまとめて削除" }); } catch (_) {}
        if (res && !res.error) ok++;
        else { ng = rs.length - ok; why = res?.error || "結果を再確認してください。"; break; }
      }
      S.sel.clear();
      closeSheet(); closeDrawer(true);
      toast(ok + "件を削除しました。「削除した申込」から戻せます" + (ng ? "(" + ng + "件は削除できませんでした" + (why ? ": " + why : "") + ")" : ""), ng ? "err" : "ok");
      reload();
    }, true);
  }

  function renderList() {
    const d = S.data, box = S.listBox;
    const pc = isPC();
    const focused = pc !== renderedPC && doc.activeElement === doc.body ? listFocus : doc.activeElement;
    const restoreFocus = box.contains(focused);
    const focusedRow = restoreFocus ? focused.closest("[data-sid]") : null;
    const rows = visible();
    // 選択は、いま台帳にある申込だけ残す(削除・取り消しの後の取り残しを防ぐ)
    const alive = new Set(d.rows.map(r => r.submission_id));
    [...S.sel].forEach(id => { if (!alive.has(id)) S.sel.delete(id); });
    const pick = (r) => h("label", { class: "ed-pick", title: "まとめて操作する申込を選ぶ", onclick: (e) => e.stopPropagation() },
      h("input", { type: "checkbox", checked: S.sel.has(r.submission_id) ? "" : null, "aria-label": (r.team_name || "(団体名なし)") + " を選ぶ",
        onchange: (e) => { if (e.target.checked) S.sel.add(r.submission_id); else S.sel.delete(r.submission_id); renderList(); } }));
    const empty = rows.length ? null : d.rows.length
      ? h("div", { class: "ed-empty" }, h("p", { style: "margin:0 0 8px" }, "条件に合う申込は見つかりません。"),
        h("button", { class: "ed-btn", type: "button", onclick: () => { S.q = ""; S.only = "all"; S.ev = ""; renderDesk(); } }, "条件を消す"))
      : h("div", { class: "ed-empty" }, h("p", { style: "margin:0 0 8px" }, "まだ申込はありません。"),
        h("button", { class: "ed-btn", type: "button", onclick: copyUrl }, "申込URLをコピー"));
    const list = pc ? [desktopList(d, rows, pick, empty)] : mobileList(d, rows, pick, empty);
    renderedPC = pc;
    box.replaceChildren(bulkBar(rows), ...list);
    if (restoreFocus) {
      const target = listRowControl(focusedRow?.dataset.sid, focused.matches("input[type=checkbox]"))
        || S.main.querySelector(".ed-find input");
      target?.focus({ preventScroll: true });
    }
  }

  function listRowControl(sid, checkbox = false) {
    if (!sid) return null;
    const row = S.listBox.querySelector('[data-sid="' + root.CSS.escape(sid) + '"]');
    if (checkbox) return row?.querySelector("input[type=checkbox]");
    return isPC() ? row : row?.querySelector(".ed-row");
  }

  function mobileList(d, rows, pick, empty) {
    const ledger = h("div", { class: "ed-ledger" }, rows.map(r => {
      const cancelled = isCancelledRow(r);
      return h("div", { class: "ed-rowwrap" + (S.sel.has(r.submission_id) ? " is-sel" : "") + (cancelled ? " is-cancelled-row" : ""), "data-sid": r.submission_id }, pick(r),
        h("button", { class: "ed-row", type: "button", onclick: (e) => openSub(r.submission_id, e.currentTarget) },
          h("span", { class: "ed-row__team" }, r.team_name || "(団体名なし)", cancelled ? h("small", { class: "ed-cxl" }, "取り消し済み") : null),
          h("span", { class: "ed-row__sum ed-num" }, r.entries, h("small", {}, "出場")),
          h("span", { class: "ed-row__by" }, d.events.filter(e => count(r, e.name)).map((e, i) =>
            [i ? "・" : "", e.short + " ", h("b", { class: "ed-num" }, count(r, e.name))])),
          r.issues.length ? h("span", { class: "ed-row__tags" }, r.issues.map(tagOf)) : null));
    }), empty);
    return [ledger, h("div", { class: "ed-totals ed-num" },
      d.events.map(e => h("div", {}, h("span", {}, e.short), h("b", {}, e.count))),
      h("div", {}, h("span", {}, "出場確定 計"), h("b", {}, d.totals.entries)))];
  }

  function desktopList(d, rows, pick, empty) {
    const tr = (r) => {
      const cancelled = isCancelledRow(r);
      const sel = (e) => openSub(r.submission_id, e.currentTarget);
      return h("tr", { tabindex: "0", "data-sid": r.submission_id, "aria-selected": String(S.picked === r.submission_id), class: cancelled ? "is-cancelled-row" : "", onclick: sel,
        onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); sel(e); } } },
        h("td", {}, h("span", { class: "ed-tcell" }, pick(r), h("span", {}, r.team_name || "(団体名なし)", cancelled ? h("small", { class: "ed-cxl" }, "取り消し済み") : null))),
        d.events.map(e => { const c = count(r, e.name); return h("td", { class: "num" + (c ? "" : " zero") }, c || "−"); }),
        h("td", { class: "num sum" }, r.entries), h("td", {}, ROUTE[r.route] || ""), h("td", { class: "num" }, jpDate(r.received_at)),
        h("td", { class: "ed-issuecell" }, r.issues.length ? h("span", { class: "ed-tag " + (r.issues.some(i => i.type === "dup") ? "ed-tag--dup" : "ed-tag--warn"), title: r.issues.map(i => i.title).join(" / ") }, r.issues[0].title + (r.issues.length > 1 ? " ほか" + (r.issues.length - 1) + "件" : "")) : ""));
    };
    const sortHead = (key,label,className="")=>h("th",{scope:"col",class:"ed-sortable "+className,"aria-sort":sortAria(key)},
      h("button",{type:"button",class:"ed-sort-button","data-sort":key,onclick:()=>sortBy(key)},label,
        h("span",{"aria-hidden":"true"},sortMark(key))));
    return h("div", { class: "ed-wrap" },
      h("div", { class: "ed-table", tabindex: "0", "aria-label": "申込の台帳" },
        rows.length ? h("table", {},
          h("thead", {}, h("tr", {}, sortHead("name","団体名"),
            d.events.map(e=>sortHead("ev:"+e.name,e.name,"ed-ev"+gxClass(e.name))),
            sortHead("entries","出場確定数"),h("th",{scope:"col"},"受付方法"),sortHead("received","受付日"),sortHead("issues","要確認"))),
          h("tbody", {}, rows.map(tr)),
          h("tfoot", {}, h("tr", {}, h("td", {}, "申込 " + d.totals.teams + "団体"),
            d.events.map(e => h("td", { class: "num" }, e.count)), h("td", { class: "num" }, d.totals.entries), h("td", {}), h("td", {}), h("td", {}))))
          : h("div", { style: "padding:0 12px" }, empty)));
  }

  // 行を押すと右から大きな詳細パネルが滑り込む。同じ行をもう一度押す・閉じる・Esc で滑り出る。
  // 左の台帳はパネルぶんだけ幅を絞って見え続ける(PC)。スマホは全幅のパネル。
  // 申込の詳細は各団体の行を開いたときに取得する。受付一覧の読み込みと分けて画面表示を軽くする。
  function openSub(sid, trigger) {
    const r = S.data.rows.find(x => x.submission_id === sid);
    if (!r) return;
    if (S.drawer && S.picked === sid) return closeDrawer();
    S.picked = sid;
    if (isPC()) markPicked();
    loadDrawer(r, trigger);
  }
  function markPicked() {
    S.listBox.querySelectorAll(".ed-table tbody tr").forEach(tr => tr.setAttribute("aria-selected", String(tr.dataset.sid === S.picked)));
  }
  async function loadDrawer(summary, trigger) {
    const tid = S.tid, sid = summary.submission_id;
    const drawer = showDrawer(summary.team_name || "(団体名なし)", trigger);
    const request = drawer.request = Symbol();
    if (drawer.body.contains(doc.activeElement)) drawer.closeButton.focus({ preventScroll: true });
    drawer.body.replaceChildren(h("p", { class: "ed-sub", role: "status" }, "申込の詳細を読み込んでいます…"));
    drawer.box.scrollTop = 0;
    let result;
    try { result = await api().get(deskUrl(tid) + "?submission_id=" + encodeURIComponent(sid)); } catch (_) {}
    // 閉じた詳細や、別の申込を開いたあとに届いた応答を表示しない。
    if (S.drawer !== drawer || drawer.request !== request || S.view !== "desk" || S.tid !== tid) return;
    const row = result?.row;
    if (result?.error || row?.submission_id !== sid) {
      drawer.body.replaceChildren(failBox(result?.error || "申込の詳細を読み込めませんでした。", () => loadDrawer(summary)));
      return;
    }
    drawer.title.textContent = row.team_name || "(団体名なし)";
    drawer.body.replaceChildren(...detail(row).flat().filter(Boolean));
  }

  function showDrawer(title, trigger) {
    if (S.drawer) {
      S.drawer.title.textContent = title;
      if (trigger) S.drawer.before = trigger;
      return S.drawer;
    }
    const bg = h("div", { class: "ed-drawer-bg", onclick: () => closeDrawer() });
    const titleEl = h("h2", {}, title);
    const body = h("div", { class: "ed-drawer__body" });
    const closeButton=h("button",{class:"ed-drawer__x",type:"button",onclick:()=>closeDrawer()},"閉じる");
    const box = h("aside", { class: "ed-drawer", role: "dialog", "aria-label": "申込の中身", "aria-modal":!isPC() },
      h("div", { class: "ed-drawer__head" }, titleEl,
        closeButton), body);
    const esc = (e) => {
      if (doc.querySelector(".ed-sheet")) return;
      if (e.key==="Escape") { closeDrawer();return; }
      if (e.key!=="Tab" || isPC()) return;
      const nodes=[...box.querySelectorAll("button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),details > summary")]
        .filter(el=>el.getClientRects().length>0);
      const first=nodes[0],last=nodes.at(-1),active=doc.activeElement;
      if (!box.contains(active) || (e.shiftKey ? active===first : active===last)) {
        e.preventDefault();(e.shiftKey?last:first)?.focus();
      }
    };
    doc.addEventListener("keydown", esc);
    doc.body.append(bg, box);
    doc.getElementById("entryDesk").classList.add("is-drawer");
    root.requestAnimationFrame(() => root.requestAnimationFrame(() => { bg.classList.add("on"); box.classList.add("on"); }));
    S.drawer = { box, bg, title: titleEl, body, esc, before: trigger, closeButton };
    closeButton.focus({preventScroll:true});
    return S.drawer;
  }
  function closeDrawer(now) {
    const d = S.drawer;
    if (!d) return;
    const sid = S.picked;
    const tid = S.tid;
    S.drawer = null;
    S.picked = "";
    if (S.listBox && isPC()) markPicked();
    const rootEl = doc.getElementById("entryDesk");
    if (rootEl) rootEl.classList.remove("is-drawer");
    doc.removeEventListener("keydown", d.esc);
    const done = () => {
      if (!d.box.isConnected) return;
      const restoreFocus = d.box.contains(doc.activeElement) || doc.activeElement === doc.body;
      d.bg.remove();
      d.box.remove();
      if (!restoreFocus || S.drawer || S.view !== "desk" || S.tid !== tid || !S.listBox?.isConnected) return;
      // 別の幅の一覧に切り替わった場合も、同じ申込のボタンまたは行に戻す。
      const target = d.before?.isConnected ? d.before : listRowControl(sid) || S.main.querySelector(".ed-find input");
      target?.focus({ preventScroll: true });
    };
    if (now) return done();
    d.box.classList.remove("on"); d.bg.classList.remove("on");
    d.box.addEventListener("transitionend", done, { once: true });
    root.setTimeout(done, 400);
  }

  function entryPeople(entry) {
    return entry.people || (entry.kind === "team" ? (entry.members || []).map(name => ({ name }))
      : [{ name: entry.label, kana: entry.kana }]);
  }
  function jttaConfirmedMark(verified) {
    return verified === true ? h("span", { class: "ed-jtta-verified" },
      h("span", { "aria-hidden": "true" }, "✓"), "JTTA確認済") : null;
  }
  function unmatchedPlayers(entries) {
    const rows = entries.filter(entry => !["cancelled", "rejected"].includes(entry.status)).flatMap(entry =>
      entryPeople(entry).filter(person => person.name?.trim() && !person.player_id)
        .map(person => ({ ...person, event: entry.event })));
    if (!rows.length) return null;
    return h("details", { class: "ed-fold ed-unmatched", open: true },
      h("summary", {}, h("b", {}, "選手ID未照合"), h("span", {}, rows.length + "枠")),
      h("ul", {}, rows.map(person => h("li", { class: "ed-person__line" },
        h("b", {}, person.name),
        h("span", { class: "ed-person__team" }, [person.event, person.team].filter(Boolean).join("・"))))));
  }
  // 申込と選手DBで氏名表記が違う場合の照合欄。採用する氏名を選んでから確定する。
  // 台帳の検索条件と位置は画面内だけで保持し、選手や団体の名前は履歴に書き込まない。
  function inspectPlayer(player) {
    deskReturn={hash:root.location.hash, sid:S.picked, y:root.scrollY, top:S.drawer.body.scrollTop, player};
    root.location.hash="players";
  }
  function nameDifferences(row) {
    if (!row.name_differences?.length) return null;
    return h("details", { class: "ed-fold", open: true },
      h("summary", {}, h("b", {}, "選手DBとの氏名の相違"), h("span", {}, row.name_differences.length + "枠")),
      h("ul", { class: "ed-plist" }, row.name_differences.map(item => {
        const options = item.candidates;
        const selected = h("select", {}, options.length > 1 ? h("option", { value: "" }, "本人の候補を選ぶ") : null,
          options.map(p => h("option", { value: p.player_id }, [p.name, root.TT.playerTeamLabel(p), p.player_no && "選手番号 " + p.player_no].filter(Boolean).join("／"))));
        const choice = h("select", {}, h("option", { value: "" }, "保留"),
          h("option", { value: "database" }, "選手DBの氏名で申込を訂正"),
          h("option", { value: "entry" }, "申込の氏名で選手DBを訂正"));
        const save = h("button", { class: "ed-btn ed-btn--main", type: "submit", disabled: true }, "氏名を確定する");
        const status = h("p", { class: "ed-sub", role: "status" });
        const inspect = h("button",{class:"ed-btn",type:"button",onclick:()=>inspectPlayer(selected.value)},"候補の戦績・所属を確認");
        const update = () => { inspect.disabled=!selected.value; save.disabled = !selected.value || !choice.value; };
        update();
        selected.addEventListener("change", () => { choice.value = ""; update(); });
        choice.addEventListener("change", update);
        const form = h("form", { class: "ed-recovery__form" },
          h("label", { class: "ed-recovery__field" }, h("b", {}, "選手DBの氏名・所属"), selected),inspect,
          h("label", { class: "ed-recovery__field" }, h("b", {}, "正しい氏名"), choice),
          h("p", { class: "ed-sub" }, "同一人物と確認できない場合は保留にしてください。選手DBを訂正すると、元の氏名は別名として残ります。"),
          save, status);
        form.addEventListener("submit", async event => {
          event.preventDefault();
          if (save.disabled) return;
          const player = options.find(p => p.player_id === selected.value);
          const body = { submission_id: row.submission_id, entrant_id: item.entrant_id, slot: item.slot,
            choice: choice.value, player_id: player.player_id, entry_name: item.name, database_name: player.name };
          inspect.disabled = save.disabled = selected.disabled = choice.disabled = true;
          status.textContent = "";
          let result;
          try { result = await api().post(deskUrl(S.tid) + "/name-review", body); } catch (_) {}
          selected.disabled = choice.disabled = false;
          update();
          if (!result?.ok) {
            status.textContent = result?.error || "氏名を確定できませんでした。詳細を開き直して確認してください。";
            return;
          }
          toast("氏名を確定し、選手DBと紐づけました", "ok");
          if (form.isConnected) await reload();
        });
        return h("li", {}, h("b", {}, item.event), h("p", { class: "ed-sub" }, "申込の氏名：", h("b", {}, item.name),
          item.team ? "（" + item.team + "）" : ""), form);
      })));
  }
  // ペアやチームの並びは変えず、出場者ごとに登録済みの選手台帳へ案内する。
  function groupPlayers(entry, teamEntry) {
    const people = entryPeople(entry);
    const summary = [entry.pair_wish ? "ペア希望" : "",
      !teamEntry && S.data.tournament.zendo_enabled ? "全道出場 " + (entry.zendo || "未回答") : "",
      entry.status === "cancelled" ? "取り消し済み" : "", entry.status === "pending" ? "承認待ち" : ""].filter(Boolean).join("・");
    return [
      teamEntry ? [h("b", {}, entry.team_label || entry.label), people.length ? h("small", {}, people.length + "名") : null] : null,
      people.map(person => h("div", { class: "ed-person" },
        h("div", { class: "ed-person__text" },
          h("div", { class: "ed-person__line" },
            h("b", {}, person.name || "氏名未記入"),
            jttaConfirmedMark(person.jtta_verified),
            h("span", { class: "ed-person__team" + (person.team ? "" : " is-unknown") },
              person.team ? "所属 " + person.team : "所属未記入")),
          person.kana || !teamEntry ? h("small", {}, person.kana || "ふりがな空欄") : null),
        person.player_id ? h("a", {
          class: "ed-btn ed-person__link",
          onclick:e=>{
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            inspectPlayer(person.player_id);
          },
          href: "/admin/#players/" + encodeURIComponent(person.player_id) + "/" + encodeURIComponent(S.data.tournament.id),
          target: "_blank", rel: "noopener",
          "aria-label": person.name + "の選手DBを開く",
        }, "選手DBを開く") : person.name?.trim() ? h("span", { class: "ed-person__unmatched" }, "ID未照合") : null)),
      summary ? h("small", { class: "ed-person__status" }, summary) : null,
    ];
  }
  function eventGroups(r) {
    const order = S.data.events.map(e => e.name);
    const by = new Map();
    r.players.forEach(p => { if (!by.has(p.event)) by.set(p.event, []); by.get(p.event).push(p); });
    const names = [...by.keys()].sort((a, b) => {
      const ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    });
    return h("div", { class: "ed-groups" }, names.map(ev => {
      const list = by.get(ev);
      const live = list.filter(p => p.status !== "cancelled");
      const kind = (list[0] && list[0].kind) || "singles";
      const unit = kind === "team" ? "チーム" : kind === "doubles" ? "組" : "名";
      return h("section", { class: "ed-group" },
        h("h3", { class: "ed-group__h" + gxClass(ev) }, ev, h("span", { class: "ed-num" }, live.length + unit)),
        h("ul", { class: "ed-plist" }, list.map(p => h("li", { class: p.status === "cancelled" ? "is-cancelled" : "" },
          groupPlayers(p, p.kind === "team")))));
    }));
  }

  function restoredMailForm(submission, item) {
    const reference = h("input", { type: "text", minlength: "5", maxlength: "120", autocomplete: "off" });
    const referenceField = h("label", { class: "ed-recovery__field", hidden: true },
      h("b", {}, "送信サービスの記録番号"), reference);
    const check = h("input", { type: "checkbox", required: true });
    const statement = h("span", {});
    const confirm = h("label", { class: "ed-recovery__check", hidden: true }, check, statement);
    const button = h("button", { class: "ed-btn ed-btn--main", type: "submit", disabled: true }, "照合結果を保存");
    const status = h("div", { class: "ed-sub", role: "alert" });
    const decision = h("select", {},
      h("option", { value: "" }, "保留（送信状況が不明）"),
      h("option", { value: "sent" }, "メールサーバー受付済み"),
      item.evidence_state !== "sent" ? h("option", { value: "resend" }, "未送信を確認・再送する") : null);
    const usesRecord = () => (decision.value === "sent" && item.evidence_state === "sent") ||
      (decision.value === "resend" && item.evidence_state === "unsent");
    decision.addEventListener("change", () => {
      referenceField.hidden = !decision.value || usesRecord();
      reference.disabled = referenceField.hidden;
      reference.required = !reference.disabled;
      confirm.hidden = !decision.value;
      check.disabled = confirm.hidden;
      check.checked = false;
      button.disabled = !decision.value;
      statement.textContent = decision.value === "resend" ? "この宛先に未受理の記録があることを確認した" : "この宛先に受付済みの記録があることを確認した";
      status.textContent = "";
    });
    const form = h("form", { class: "ed-recovery__form" },
      h("label", { class: "ed-recovery__field" }, h("b", {}, "照合結果"), decision),
      referenceField, confirm, button, status);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!decision.value || !check.checked) return;
      button.disabled = true;
      status.textContent = "";
      const body = { kind: item.kind, job_id: item.job_id, recipient: item.recipient,
        decision: decision.value, source: usesRecord() ? "record" : "provider", reference: reference.disabled ? "" : reference.value, confirmed: true };
      let res;
      try { res = (await app().ownerFetch("/api/owner/entry-mail-recovery/" + encodeURIComponent(submission), { method: "POST", body })).json; }
      catch (_) {}
      if (!res?.ok) {
        status.textContent = res?.error || "照合結果を確認できませんでした。受付台帳で確認してください。";
        button.disabled = false;
        return;
      }
      toast(res.queued ? "確認した宛先だけ再送を予約しました" : "受付済みの記録を反映しました", "ok");
      if (form.isConnected) reload();
    });
    return form;
  }

  function restoredMail(r) {
    if (!r.mail_recovery?.length) return null;
    const owner = app().session?.owner;
    const heldCount = r.mail_recovery.filter(row => row.status === "held").length;
    return h("details", { class: "ed-fold ed-recovery", open: true },
      h("summary", {}, h("b", {}, "メール送信状況の照合"), h("span", {}, heldCount + "通保留")),
      h("ul", { class: "ed-plist" }, r.mail_recovery.map(item => {
        const label = (item.kind === "change" ? "申込修正・" : "新規申込・") + (item.recipient === "admin" ? "事務局通知" : "申込者控え");
        const state = ({ sent: "受付済みの記録あり", unsent: "未送信の記録あり" })[item.evidence_state] || "送信状況不明";
        return h("li", {},
          h("b", {}, label),
          h("small", {}, jpDateTime(item.created_at) + "・" + (item.status === "queued" ? "再送を予約済み" : "保留｜" + state)),
          item.status === "held" && owner ? h("details", { class: "ed-fold" },
            h("summary", {}, "この宛先を照合"),
            h("p", { class: "ed-sub" }, "記録が見つからない場合は、保留のままにしてください。"),
            h("small", { class: "ed-recovery__message" }, "照合用 Message-ID: " + item.message_id),
            restoredMailForm(r.submission_id, item)) : null);
      })));
  }

  // 申込1件の中身(PCの右・スマホの下から出るシートで共通)
  function pairButton(r,i,reviewed) {
    const tid=S.tid;
    const label=reviewed?"重複の確認を取り消す":"重複なしとして確認";
    return h("div",{},h("button",{class:"ed-btn",type:"button",onclick:()=>confirmSheet(
      label,i.detail+"。双方の申込の重複表示だけを変更します。選手IDや参加内容は変わりません。",label,async()=>{
        let res;
        try { res=await api().post(deskUrl(tid)+"/pair-review",{
          submission_id:r.submission_id,fingerprint:i.fingerprint,reviewed:!reviewed
        }); } catch (_) {}
        if (S.view!=="desk" || tid!==S.tid || S.picked!==r.submission_id) return;
        closeSheet();
        if (!res?.ok) toast(res?.error||"保存を確認できません。最新の台帳を確認してください。","err");
        await reload();
      })},label));
  }

  function detail(r) {
    const t = tournamentObj();
    const live = r.players.filter(p => p.status !== "cancelled");
    return [
      h("p", { class: "ed-sub" }, [r.contact_name ? "申込者 " + r.contact_name : "", jpDateTime(r.received_at) + " 受付", ROUTE[r.route] || ""].filter(Boolean).join("・")),
      root.KTTARecordHistory?.create("submission", r.submission_id),
      nameDifferences(r),
      unmatchedPlayers(r.players),
      (r.mail || []).map(m => h("p", { class: "ed-sub" },
        (m.recipient === "change" ? (m.state === "sent" && !m.applicant_sent && !m.admin_sent ? "修正の事務局通知（PDF添付開始前）" : "修正のPDF控え・事務局通知") + (m.created_at ? "（修正 " + jpDateTime(m.created_at) + "）" : "") : m.recipient === "admin" ? "運営通知" : "申込者控え") + "：" +
        (m.state === "pending" && m.wait_reason === "quota"
          ? "送信枠の回復待ち" + (m.due_at ? "（再開予定 " + jpDateTime(m.due_at) + "）" : "")
          : ({ pending: "送信待ち", sending: "送信中", sent: "メールサーバー受付済み", failed: "送信失敗", skipped: "送信対象外", restore_hold: "送信結果の確認待ち" }[m.state] || "未確認")) +
        mailDateText(m))),
      restoredMail(r),
      r.issues.filter(i => !["mail_recovery", "name_difference"].includes(i.type)).map(i => h("div", { class: "ed-issue" + (i.type === "dup" ? " ed-issue--dup" : "") },
        h("b", {}, i.title), h("br"), i.detail,
        i.type === "dup" && i.fingerprint ? pairButton(r,i,false) : null,
        i.type === "mail" ? h("div", {}, h("button", { class: "ed-btn", type: "button", onclick: (e) => resend(r, i, e.currentTarget) }, "このメールを再送")) : null)),
      (r.reviewed_pairs||[]).map(i=>h("div",{class:"ed-issue"},h("b",{},"重複なし・確認済み"),h("br"),i.detail,pairButton(r,i,true))),
      eventGroups(r),
      h("div", { class: "ed-btns" },
        h("button", { class: "ed-btn ed-btn--main", type: "button", onclick: () => { closeSheet(); app().openSubmissionEdit(t, r.submission_id, reload); } }, "内容を直す"),
        live.length ? h("button", { class: "ed-btn ed-btn--quiet", type: "button", onclick: () => cancelNow(r, live) }, "この申込を取り消す") : null,
        live.length ? h("button", { class: "ed-btn", type: "button",
          onclick: () => app().openAuthedHtmlWindow("/api/tournaments/" + t.id + "/receipt-print.html?team=" + encodeURIComponent(r.team_name || ""), KTTAFiles.title("領収書", S.data.tournament, r.team_name)) }, "この団体の領収書を印刷") : null),
      !app().session?.owner ? (live.length ? null : h("p", { class: "ed-sub" }, "この申込は取り消し済みです。")) : live.length
        ? h("div", { class: "ed-danger" }, h("p", { class: "ed-sub" }, "取り消しは出場を数から外すだけで、あとで元に戻せます。申込そのものを台帳から消す削除は、取り消した申込だけできます。"))
        : h("div", { class: "ed-danger" },
          h("p", { class: "ed-sub" }, "この申込は取り消し済みです。台帳から消すときは削除します（削除前の内容は控えに残り、あとで戻せます）。"),
          h("button", { class: "ed-btn ed-btn--danger", type: "button", onclick: () => deleteAsk(r) }, "この申込を削除")),
    ];
  }

  // 元に戻せない操作だけ、対象の名前を入れた確認を出す。戻せる操作(取り消し・保存)は確認なしで行い、画面下に「元に戻す」を数秒出す。
  function confirmSheet(title, text, okLabel, onOk, danger) {
    const go = h("button", { class: "ed-btn" + (danger ? " ed-btn--danger" : " ed-btn--main"), type: "button" }, okLabel);
    sheet(title, [
      h("p", { class: "ed-sub", style: "margin:8px 0 14px" }, text),
      h("div", { class: "ed-btns" }, go, h("button", { class: "ed-btn ed-btn--quiet", type: "button", onclick: () => closeSheet() }, "やめる")),
    ]);
    go.addEventListener("click", async () => { go.disabled = true; const ok = await onOk(); if (ok === false) go.disabled = false; });
  }
  // 画面下の「◯◯しました [元に戻す]」。数秒で消える
  let undoBox = null, undoTimer = null;
  function undoToast(msg, onUndo) {
    if (undoBox) { undoBox.remove(); clearTimeout(undoTimer); }
    const b = h("button", { class: "ed-btn ed-btn--quiet", type: "button" }, "元に戻す");
    undoBox = h("div", { class: "ed-undo", role: "status" }, h("span", {}, msg), b);
    doc.body.append(undoBox);
    const close = () => { if (undoBox) { undoBox.remove(); undoBox = null; } clearTimeout(undoTimer); };
    b.addEventListener("click", async () => { b.disabled = true; const ok = await onUndo(); close(); if (ok !== false) toast("元に戻しました", "ok"); });
    undoTimer = root.setTimeout(close, 9000);
  }

  async function resend(r, i, btn) {
    const label=i.recipient==="change" ? "修正のPDF控え・事務局通知（未送信の宛先のみ）" : i.recipient==="admin" ? "運営通知" : "申込者控え";
    confirmSheet("メールを再送します", (r.team_name || "(団体名なし)") + " の" + label + "メールを、もう一度送ります。送ったメールは取り消せません。", "再送する", async () => {
      btn.disabled = true;
      const url = "/api/submissions/" + r.submission_id + "/mail-resend";
      let res = null;
      try { res = await api().post(url, { recipient: i.recipient, notice_id:i.notice_id }); } catch (_) {}
      if (res?.ok !== true) { btn.disabled = false; toast(res?.error || "再送の予約を確認できませんでした", "err"); return false; }
      toast("メールの再送を予約しました", "ok");
      closeSheet();
      reload();
    });
  }

  // 取り消し: 戻せる操作なので確認は出さず、すぐ取り消して「元に戻す」を出す。全出場を1つの変更として取り消す
  async function cancelNow(r, live) {
    const name = r.team_name || "(団体名なし)";
    const ids = live.map(p => p.entrant_id);
    let res = null;
    try { res = await api().put("/api/submissions/" + r.submission_id, { entries: ids.map(id => ({ entrant_id: id, cancel: true })), reason: "運営が取り消し" }); } catch (_) {}
    if (res?.ok !== true) return toast(res?.error || "取消結果を確認できませんでした。一覧で確認してください", "err");
    closeDrawer(true);
    await reload();
    undoToast(name + " の申込を取り消しました", async () => {
      let r2 = null;
      try { r2 = await api().put("/api/submissions/" + r.submission_id, { entries: ids.map(id => ({ entrant_id: id, restore: true })), reason: "取り消しを元に戻した" }); } catch (_) {}
      if (r2?.ok !== true) { toast(r2?.error || "取消の復元結果を確認できませんでした", "err"); return false; }
      reload();
    });
  }

  // 削除: 元に戻せない操作として、対象名入りの確認を出す(削除前の中身は控えに残り「削除した申込」から戻せる)
  function deleteAsk(r) {
    const name = r.team_name || "(団体名なし)";
    confirmSheet(name + " の申込を削除します", "出場 " + r.players.length + " 件を台帳から削除します。削除前の内容は控えに残り、「削除した申込」から元に戻せます。", "削除する", async () => {
      let res = null;
      try { res = await api().post("/api/submissions/" + r.submission_id + "/delete", { reason: "運営が削除" }); } catch (_) {}
      if (!res || res.error) { toast((res && res.error) || "削除できませんでした", "err"); return false; }
      toast("削除しました。「削除した申込」から戻せます", "ok");
      closeSheet(); closeDrawer(true);
      reload();
    }, true);
  }

  // 削除した申込の一覧と、元に戻す操作
  async function deletedSheet() {
    let res = null;
    try { res = await api().get("/api/tournaments/" + encodeURIComponent(S.tid) + "/deleted-submissions"); } catch (_) {}
    const items = (res && res.items) || [];
    sheet("削除した申込", items.length ? h("ul", { class: "ed-plist" }, items.map(it => h("li", {},
      h("b", {}, it.team_name || "(団体名なし)"),
      h("small", {}, it.entrant_count + "件・" + String(it.deleted_at || "").slice(0, 16) + (it.operator ? "・担当 " + it.operator : "") + (it.reason ? "・" + it.reason : "")),
      it.restored_at ? h("small", {}, "元に戻し済み")
        : h("button", { class: "ed-btn", type: "button", style: "margin-top:6px;min-height:40px", onclick: async (e) => {
          e.currentTarget.disabled = true;
          let r2 = null;
          try { r2 = await api().post("/api/deleted-submissions/" + it.id + "/restore", {}); } catch (_) {}
          if (!r2 || r2.error) { e.currentTarget.disabled = false; return toast((r2 && r2.error) || "戻せませんでした", "err"); }
          toast("元に戻しました", "ok"); closeSheet(); reload();
        } }, "元に戻す")))) : h("p", { class: "ed-sub", style: "margin:10px 0" }, "削除した申込はありません。"));
  }

  function addSheet() {
    const t = tournamentObj();
    sheet("申込を追加する", [
      h("p", { class: "ed-sub", style: "margin:8px 0 12px" }, "Webフォームの申込は自動で入ります。紙・電話で届いた分をここから足すと、同じ台帳に揃います。"),
      h("div", { style: "display:grid;gap:8px" },
        h("button", { class: "ed-btn ed-btn--main", type: "button", onclick: () => { closeSheet(); app().openManualSubmission(t, reload); } }, "紙・電話の分を手で入力する")),
    ]);
  }

  // 下から出るシート(PCでは中央)。Esc・背景・閉じるで閉じ、開く前の場所へフォーカスを戻す
  let sheetClose = null;
  function sheet(title, body) {
    closeSheet();
    const before = doc.activeElement;
    const bg = h("div", { class: "ed-sheet-bg", onclick: () => closeSheet() });
    const box = h("section", { class: "ed-sheet", role: "dialog", "aria-modal": "true", "aria-label": title },
      h("button", { class: "ed-sheet__x", type: "button", onclick: () => closeSheet() }, "閉じる"),
      h("h2", {}, title), body);
    const esc = (e) => { if (e.key === "Escape") closeSheet(); };
    doc.addEventListener("keydown", esc);
    doc.body.append(bg, box);
    box.querySelector("button").focus();
    sheetClose = () => { bg.remove(); box.remove(); doc.removeEventListener("keydown", esc); try { if (before) before.focus(); } catch (_) {} };
  }
  function closeSheet() { if (sheetClose) { const f = sheetClose; sheetClose = null; f(); } }

  // ── 画面の切替(index.html の handleHash から呼ぶ) ──
  // 受付台帳で扱うハッシュなら表示して true。既存のタブなら隠して false。
  function route(hash) {
    const parts = String(hash || "").replace(/^#/, "").split("/");
    const type = parts[0], id = parts[1];
    // 年度指定は統計内の履歴だけに残し、ホームの参加費リンクは必ずその大会を開く。
    if (type!=="statistics" && root.location?.search?.includes("stats=annual")) {
      const url = new URL(root.location.href);
      url.searchParams.delete("stats");
      url.searchParams.delete("fy");
      root.history.replaceState(root.history.state,"",url);
    }
    const restore = deskReturn?.hash===hash ? deskReturn : null;
    if (deskReturn && (type!=="players" || id)) {
      deskReturn=null;
      doc.querySelector(".pl .kh-return")?.remove();
    }
    closeSheet(); closeDrawer(true);
    if (root.EntryStatistics) root.EntryStatistics.stop();
    if (type === "spectator-trial") { showSpectatorTrial(); return true; }
    if (type === "statistics") { showStatistics(id ? decodeURIComponent(id) : currentCup || store.get("ktta.desk.last")); return true; }
    if (!type || type === "home") { showHome(id ? decodeURIComponent(id) : currentCup); return true; }
    if ((type === "reception" || (type==="desk" && !isFull())) && id) {
      showDesk(decodeURIComponent(id),false,{restore, warn:!restore && parts[2]==="warn",
        sid:restore?.sid || (parts[2]==="warn" && parts[3]?decodeURIComponent(parts[3]):"")}); return true; }
    if (type === "list" || type === "reception" || type === "league" || type === "tournaments") { showList(); return true; }
    if (isFull()) {
      // 大会運営モード(ベータ版): 大会のページだけここで持つ。進行・選手DB・監督は既存の画面へ進む
      if ((type === "t" || type === "desk" || type === "tournament") && id) { showFullTournament(decodeURIComponent(id)); return true; }
      if (type === "more") { showMore(); return true; }
      hide(type);
      return false;
    }
    if (type === "more") { showMore(); return true; }
    if ((type === "desk" || type === "t" || type === "tournament") && id) { showDesk(decodeURIComponent(id)); return true; }
    if (type === "desk") {
      const last = store.get("ktta.desk.last");
      if (last) showDesk(last); else showList();
      return true;
    }
    hide(type);
    return false;
  }

  function showStatistics(tid) {
    if (tid && !tid.startsWith("participation:")) currentCup=tid;
    S.view = "statistics"; S.tid = tid || "";
    frame("statistics", root.EntryStatistics.mount({ tournamentId: S.tid, onSelect:id=>{
      if (S.tid === id) return;
      S.tid = id;
      if (id && !id.startsWith("participation:")) currentCup=id;
      S.root.querySelector(".ed-top")?.replaceWith(top("statistics"));
    } }));
  }

  root.EntryDesk = { fromDesk:()=>deskReturn, route, hide, close: () => { closeSheet(); closeDrawer(true); }, refresh: () => (S.view === "desk" ? reload() : S.view === "list" ? showList() : S.view === "tour" ? showFullTournament(S.tid) : S.view === "statistics" ? showStatistics(S.tid) : null), shortEventName, jttaConfirmedMark };
})(typeof window !== "undefined" ? window : globalThis);
