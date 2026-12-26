// 管理者向け申込統計。数値・比較可否は統計APIを正本とし、画面で欠損を0に補完しない。
(function (root) {
  "use strict";
  const doc = root.document;
  const METRICS = { unique_players: ["参加者の実人数", "人"], entries: ["確定申込件数", "件"], person_slots: ["延べ出場人数", "人"], known_fee: ["確認できる参加費", "円"] };
  const METRIC_BUTTONS = { unique_players: "実人数", entries: "確定申込", person_slots: "延べ出場", known_fee: "参加費" };
  const STATUS = { confirmed: "確定", pending: "承認待ち", cancelled: "取消", rejected: "却下" };
  const DATA_STATUS = { unverified: "原資料未確認", complete: "申込原資料の全件確認済み", results_only: "結果資料から復元", mixed: "原資料と復元データが混在" };
  const REASONS = { unverified: "申込原資料の確認待ちです。", incomplete: "全件性を確認できないため比較を保留しています。", not_closed: "締切前のため最終値の比較を保留しています。", unknown_fee: "金額不明の申込があるため比較を保留しています。", unmatched_players: "選手IDが未照合のため実人数を確定できません。", no_previous: "前年の比較大会が未設定です。", zero_previous: "前年が0のため増減率は表示できません。" };
  const number = n => typeof n === "number" && Number.isFinite(n);
  const int = n => number(n) ? n.toLocaleString("ja-JP") : "未確定";
  const amount = (m, key, unit) => number(m && m[key]) ? int(m[key]) + (unit || "") : fromRecords(m) && NOT_RECORDED[key] ? "記録なし" : "未確定";
  const signed = n => number(n) ? (n > 0 ? "+" : "") + int(n) : "比較保留";
  const rate = n => number(n) ? (n > 0 ? "+" : "") + (n * 100).toFixed(1) + "%" : "比較保留";
  const reason = x => typeof x === "string" ? REASONS[x] || x : "比較条件の確認が必要です。";
  const status = s => STATUS[s] || s || "未確認";
  const genderLabel = s => ({ male: "男子", female: "女子", mixed: "混合" })[s] || s || "未設定";
  // 氏名だけの参加記録(選手DBに無し・同姓同名)は内部の識別子を画面に出さない
  const playerNumber = p => p && (p.player_no || (String(p.player_id || "").startsWith("name:") ? "" : p.player_id)) || "";
  // 集計表からの参加記録には申込件数・参加費が無い。0ではなく「記録なし」と出す。
  const SOURCE_LABEL = "集計表からの参加記録";
  const fromRecords = m => !!m && m.origin === "participation";
  const NOT_RECORDED = { entries: true, known_fee: true, saved_fee: true, estimated_fee: true, unknown_fee_entries: true, unmatched_players: true };
  // Lucideの使用分のみ同梱。ライセンス: /admin/LICENSE-lucide.txt
  const icons = {
    Search: [["path",{"d":"m21 21-4.34-4.34"}],["circle",{"cx":"11","cy":"11","r":"8"}]],
    Printer: [["path",{"d":"M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"}],["path",{"d":"M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"}],["rect",{"x":"6","y":"14","width":"12","height":"8","rx":"1"}]],
    Download: [["path",{"d":"M12 15V3"}],["path",{"d":"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"}],["path",{"d":"m7 10 5 5 5-5"}]],
    ChevronRight: [["path",{"d":"m9 18 6-6-6-6"}]],
    Check: [["path",{"d":"M20 6 9 17l-5-5"}]],
    RefreshCw: [["path",{"d":"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"}],["path",{"d":"M21 3v5h-5"}],["path",{"d":"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"}],["path",{"d":"M8 16H3v5"}]],
    ArrowUp: [["path",{"d":"m5 12 7-7 7 7"}],["path",{"d":"M12 19V5"}]],
    ArrowDown: [["path",{"d":"M12 5v14"}],["path",{"d":"m19 12-7 7-7-7"}]],
    Table2: [["path",{"d":"M9 3H5a2 2 0 0 0-2 2v4m6-6h10a2 2 0 0 1 2 2v4M9 3v18m0 0h10a2 2 0 0 0 2-2V9M9 21H5a2 2 0 0 1-2-2V9m0 0h18"}]],
    ChartNoAxesCombined: [["path",{"d":"M12 16v5"}],["path",{"d":"M16 14v7"}],["path",{"d":"M20 10v11"}],["path",{"d":"m22 3-8.646 8.646a.5.5 0 0 1-.708 0L9.354 8.354a.5.5 0 0 0-.707 0L2 15"}],["path",{"d":"M4 18v3"}],["path",{"d":"M8 14v7"}]],
    FileSpreadsheet: [["path",{"d":"M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"}],["path",{"d":"M14 2v5a1 1 0 0 0 1 1h5"}],["path",{"d":"M8 13h2"}],["path",{"d":"M14 13h2"}],["path",{"d":"M8 17h2"}],["path",{"d":"M14 17h2"}]]
  };
  function icon(name) {
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    const attributes = { viewBox:"0 0 24 24", width:18, height:18, fill:"none", stroke:"currentColor",
      "stroke-width":2, "stroke-linecap":"round", "stroke-linejoin":"round", "aria-hidden":true };
    for (const [key, value] of Object.entries(attributes)) svg.setAttribute(key, value);
    for (const [tag, attrs] of icons[name]) {
      const shape = doc.createElementNS(svg.namespaceURI, tag);
      for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, value);
      svg.append(shape);
    }
    return svg;
  }
  let generation = 0, disposePrint;
  function h(tag, attrs, ...children) {
    const el = doc.createElement(tag);
    Object.entries(attrs || {}).forEach(([key, value]) => {
      if (value === null || value === undefined || value === false && !key.startsWith("aria-")) return;
      if (key === "class") el.className = value;
      else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true && !key.startsWith("aria-") ? "" : String(value));
    });
    children.flat(Infinity).forEach(child => {
      if (child !== null && child !== undefined && child !== false) el.append(typeof child === "object" ? child : doc.createTextNode(String(child)));
    });
    return el;
  }
  function button(text, action, attrs) { return h("button", { type: "button", ...attrs, onclick: action }, text); }
  function text(text, cls) { return h("p", { class: cls || "es-note" }, text); }
  function table(caption, headings, rows) {
    return h("div", { class: "es-table-wrap", tabindex: "0", role: "region", "aria-label": caption },
      h("table", { class: "es-table" }, h("caption", {}, caption),
        h("thead", {}, h("tr", {}, headings.map(label => h("th", { scope: "col" }, label)))),
        h("tbody", {}, rows.map(row => h("tr", {}, row.map(cell => h("td", {}, cell)))))));
  }
  function stop() {
    generation++;
    if (disposePrint) disposePrint();
    disposePrint = null;
  }

  const metricKeys = Object.keys(METRICS);
  const label = key => METRIC_BUTTONS[key];
  const normalize = value => value.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
  const noPrice = (m, key) => key==="known_fee" && m?.unknown_fee_entries>0 && m.unknown_fee_entries===m.entries;
  const metricValue = (m, key) => noPrice(m,key) ? null : m?.[key];
  const asText = (m,key) => !m ? "比較先なし" : noPrice(m,key) ? "金額不明" : amount(m,key,METRICS[key]?.[1] || (key==="unknown_fee_entries"?"件":"円"));
  const badge = (message, tone) => h("span", { class: "es-tag es-" + tone }, tone === "ok" ? icon("Check") : null, message);
  function provenance(m) {
    if (fromRecords(m)) return badge("集計表のみ", "neutral");
    if (m.participation_tournaments) return badge("一部集計表", "neutral");
    if (m.unmatched_players) return badge("ID未照合 " + int(m.unmatched_players) + "枠", "pending");
    if (m.unknown_fee_entries) return badge("金額不明 " + int(m.unknown_fee_entries) + "件", "pending");
    if (!m.closed) return badge("締切前", "neutral");
    return m.comparable ? badge("原資料確認済み", "ok") : badge(DATA_STATUS[m.data_status] || "原資料未確認", "pending");
  }
  function deltaText(c, key, percent = false) {
    if (!number(c?.delta)) return "比較保留";
    if (percent) return number(c.rate) ? rate(c.rate) : "前年0";
    return signed(c.delta) + METRICS[key][1];
  }
  function change(c, key, percent = false) {
    const tone = !number(c?.delta) || (percent && !number(c.rate)) ? "pending" : c.delta > 0 ? "up" : c.delta < 0 ? "down" : "neutral";
    return h("span", { class:"es-change es-" + tone, title:c?.reason || null }, deltaText(c,key,percent));
  }
  function picker(name, items, active, select, cls) {
    return h("select", { "aria-label":name, class:cls, onchange:e=>select(e.target.value) },
      items.map(([id,title]) => h("option", { value:id, selected:String(id)===String(active) }, title)));
  }
  function search(name, value, update) {
    return h("label", { class:"es-find" }, icon("Search"),
      h("input", { type:"search", "aria-label":name, placeholder:name, autocomplete:"off", value, oninput:e=>update(e.target.value) }));
  }
  function tool(symbol, name, action, cls = "") {
    return button([icon(symbol), h("span", {}, name)], action, { class:"es-button es-tool "+cls, title:name, "aria-label":name });
  }
  function mount(options) {
    stop();
    const token = generation;
    const query = new URLSearchParams(root.location.search);
    const S = { tid: options.tournamentId || "", mode:query.get("stats")==="annual"?"annual":"tournament",
      annualYear:/^\d{4}$/.test(query.get("fy") || "")?query.get("fy"):"", requestId:0, pendingEdit:null, data:null,
      tab:"overview", metric:"unique_players", group:"all", day:null, saving:false, preview:null,
      sort:"current", descending:true, finder:"", filter:"", focusId:"", extended:false };
    const annual = () => S.mode === "annual";
    const entity = () => annual() ? "大会" : fromRecords(S.data.selected) ? "所属" : "団体";
    function rememberMode() {
      const url = new URL(root.location.href);
      if (!/^#statistics(?:\/|$)/.test(url.hash)) return;
      if (annual()) {
        url.searchParams.set("stats","annual");
        url.searchParams.set("fy",S.annualYear);
      } else {
        url.searchParams.delete("stats");
        url.searchParams.delete("fy");
        url.hash = "#statistics/" + encodeURIComponent(S.tid);
      }
      root.history.replaceState(root.history.state, "", url);
    }
    const box = h("section", { class:"es-page", "aria-label":"申込統計", "aria-busy":"true" });
    const alive = () => token === generation && box.isConnected;
    const path = tail => "/api/admin/entry-statistics/" + encodeURIComponent(S.tid) + tail;
    const currentGroup = () => S.group === "all" || annual() ? null : S.data.groups.find(g=>g.id === S.group);
    const active = () => currentGroup() || S.data;
    const current = () => currentGroup()?.current || S.data.selected;
    const unit = () => METRICS[S.metric][1];
    const partFields = {
      unmatched: ["unmatched_entries"],
      details: ["normalized_entries", "people", "issues"],
      appearances: ["player_appearances", "appearance_unlinked"],
      cumulative: ["cumulative"],
    };
    let partRequests = new Map();
    function statisticsUrl(part) {
      const query = new URLSearchParams({ part });
      if (annual()) {
        query.set("scope","annual");
        if (S.annualYear) query.set("year", S.annualYear);
      } else if (S.tid) query.set("tournament_id", S.tid);
      return "/api/admin/entry-statistics?" + query;
    }
    function ensurePart(part) {
      const data = S.data, fields = partFields[part];
      if (fields.every(key => Object.hasOwn(data, key))) return Promise.resolve();
      const pending = partRequests;
      if (!pending.has(part)) {
        const requestId = S.requestId;
        const request = root.TT.api.get(statisticsUrl(part)).then(result => {
          if (!alive() || data !== S.data || requestId !== S.requestId) return;
          if (!result || result.error || (annual() ? result.year !== data.year : result.selected_id !== data.selected_id) ||
              !fields.every(key => Object.hasOwn(result, key))) {
            throw new Error(result?.error || "統計の詳細を取得できませんでした。");
          }
          for (const key of fields) data[key] = result[key];
        }).finally(() => pending.delete(part));
        pending.set(part, request);
      }
      return pending.get(part);
    }
    async function loadDetailsInto(part, container, display) {
      const requestId = S.requestId;
      const visible = () => alive() && requestId === S.requestId && box.contains(container);
      container.replaceChildren(text("読み込んでいます…", "es-loading"));
      try {
        await ensurePart(part);
        if (visible()) display();
      } catch (error) {
        if (visible()) container.replaceChildren(text(error.message || "通信できませんでした。", "es-warning"),
          button("もう一度読み込む", () => loadDetailsInto(part, container, display), { class: "es-button" }));
      }
    }
    async function load() {
      // 年度を読み直す間に別の操作へ移った場合はフォーカスを奪わない。
      const focusKey = box.contains(doc.activeElement) ? doc.activeElement.dataset.key : null;
      const requestId = ++S.requestId;
      const extended = annual() && (["analysis","report"].includes(S.tab) || S.extended);
      // 切替中に直前の大会の明細を、次の大会のURLへ送らせない。
      box.setAttribute("aria-busy","true");
      box.replaceChildren(text("統計を読み込んでいます…","es-loading"));
      try {
        const data = await root.TT.api.get(statisticsUrl(extended ? "analysis" : "ledger"));
        if (!alive() || requestId !== S.requestId) return;
        if (!data?.selected || data.error) throw new Error(data?.error || "統計を取得できませんでした。");
        partRequests = new Map();
        S.data = data;
        S.extended = extended;
        if (annual()) S.annualYear = String(data.year);
        else S.tid = data.selected_id;
        if (!currentGroup()) S.group = "all";
        if (!annual()) options.onSelect?.(S.tid);
        rememberMode();
        S.preview = null;
        render();
        if (S.pendingEdit) openPendingEdit();
        else if (focusKey && doc.activeElement === doc.body) restoreFocus(focusKey);
      } catch (e) {
        if (!alive() || requestId !== S.requestId) return;
        box.replaceChildren(h("h1", {}, "申込・参加費の統計"), h("p",{class:"es-warning",role:"alert"},e.message || "通信できませんでした。"),
          button("もう一度読み込む", load, { class:"es-button" }),
          button("対象大会の一覧に戻る", () => switchScope("tournament",""), { class:"es-button" }));
      } finally {
        if (alive() && requestId === S.requestId) box.setAttribute("aria-busy","false");
      }
    }
    function switchScope(mode, id, edit = null) {
      if (S.saving) return;
      const wasAnnual = annual();
      const goAnnual = mode === "annual";
      if (goAnnual) S.annualYear = String(id || S.annualYear || S.data?.selected.year || "");
      else S.tid = id;
      if (edit || (goAnnual && S.tab === "cumulative")) S.tab = "overview";
      if (wasAnnual !== goAnnual) S.finder = "";
      Object.assign(S, { mode, pendingEdit:edit, day:null, focusId:"", group:"all", filter:"", extended:false });
      load();
    }
    // 年度一覧では大会の明細へ、単独大会では選んだチームの推移と内訳へ切り替える。
    function openGroup(group) {
      if (annual()) {
        S.tab = "overview";
        switchScope("tournament",group.id);
      } else {
        S.group = group?.id || "all";
        S.tab = "overview";
        S.filter = "";
        render();
      }
      box.scrollIntoView({block:"start"});
    }
    function setTab(key) {
      if (S.tab === key) return;
      S.tab = key;
      if (key === "cumulative") {
        S.group = "all";
        S.filter = "";
        if (S.metric === "person_slots") S.metric = "entries";
      }
      if (key==="analysis" && !["current","name","delta"].includes(S.sort)) { S.sort="current"; S.descending=true; }
      if (annual() && ["analysis","report"].includes(key) && !S.extended) load();
      else render();
    }
    function toolbar() {
      const segments = h("div", { class:"es-seg", role:"group", "aria-label":"統計の範囲" },
        [["tournament","大会別"],["annual","年度全体"]].map(([mode,title])=>button(title,()=>{
          if (S.mode !== mode) switchScope(mode, mode==="annual" ? null : S.tid);
        },{"data-key":"scope-"+mode,"aria-pressed":S.mode===mode})));
      const tabs = [["overview","統計台帳","Table2"], ["analysis","推移分析","ChartNoAxesCombined"]];
      if (!annual()) tabs.push(["cumulative","受付推移"]);
      const nav = h("nav", {class:"es-nav","aria-label":"統計の表示"}, tabs.map(([key,title,symbol])=>
        button([symbol ? icon(symbol) : null,title],()=>setTab(key),{"data-key":"tab-"+key,"aria-current":S.tab===key?"page":null})));
      const exports = S.tab!=="report" && !annual() && !fromRecords(S.data.selected) ? [
        currentGroup() ? tool("FileSpreadsheet","表示中の団体のExcel",()=>download("/group/"+encodeURIComponent(S.group)+"/export.xlsx","団体別申込統計",currentGroup().name),"es-primary") : null,
        tool("FileSpreadsheet","大会全体のExcel",()=>download("/export.xlsx","申込統計"))
      ] : [];
      return h("header", {class:"es-toolbar"},
        h("div",{class:"es-line"},h("h1",{},"申込・参加費の統計"),segments,nav,
          h("div",{class:"es-tools"},tool("RefreshCw","再読み込み",load,"es-refresh"),
            S.tab !== "cumulative" ? [tool("Download","表をCSV保存",exportCsv),tool("Printer",S.tab==="report"?"印刷・PDF保存":"印刷・PDF",printReport,"es-primary")] : null)),
        h("div",{class:"es-selectors"},filters(),
          S.tab==="report" ? metricTools() : exports.length ? h("div",{class:"es-tools"},exports) : null));
    }
    function metricTools() {
      return h("div",{class:"es-metrics",role:"group","aria-label":"分析指標"},metricKeys.map(key =>
        button(label(key),()=>{S.metric=key;render();},{"data-key":"metric-"+key,"aria-pressed":S.metric===key,disabled:S.tab==="cumulative"&&key==="person_slots"})));
    }
    function filters() {
      const data = S.data;
      const selectYear = year => switchScope("annual",year);
      if (annual()) return picker("集計する年度",data.years.map(y=>[y,y+"年度"]),data.year,selectYear,"es-edition");
      const series = data.series.find(s=>s.key===data.selected_series);
      const selectEdition = id => switchScope("tournament",id);
      const years=new Set(), repeats=new Set();
      for (const t of series.tournaments) {
        if (years.has(t.year)) repeats.add(t.year);
        years.add(t.year);
      }
      const items = series.tournaments.map(t=>[t.id,(t.year?t.year+"年度":"年度不明")+
        (repeats.has(t.year)&&t.date?" "+t.date.slice(5).replace("-","/"):"")+
        (repeats.has(t.year)&&series.tournaments.some(e=>e!==t&&e.date===t.date)?" "+t.name:"")]);
      return h("div",{class:repeats.size?"es-picks es-repeat":"es-picks"},
        picker("大会名",data.series.map(s=>[s.key,s.name]),series.key,key=>{
          S.finder="";
          selectEdition(data.series.find(s=>s.key===key).tournaments[0].id);
        },"es-series-select"),
        picker("年度・開催回",items,S.tid,selectEdition,"es-edition"));
    }
    function rail() {
      const data=S.data;
      const list=h("div",{class:"es-choices"});
      const item=(name,meta,onClick,selected)=>button([h("span",{},name),h("small",{},meta),icon("ChevronRight")],onClick,
        {class:"es-choice","aria-current":selected?"true":null});
      function fill() {
        const matching = annual() ? data.years : data.series.filter(s=>normalize(s.name+" "+s.tournaments.map(t=>t.name).join(" ")).includes(normalize(S.finder)));
        const nodes = matching.map(s=>{
          if (annual()) return item(s+"年度","",()=>switchScope("annual",s),s===data.year);
          const selected=s.key===data.selected_series;
          const t=selected?S.data.selected:s.tournaments[0];
          return item(s.name, t.date ? t.date.replaceAll("-","/") : "日付不明", ()=>switchScope("tournament",s.tournaments[0].id),selected);
        });
        list.replaceChildren(...(nodes.length ? nodes : [text("一致する大会はありません。","es-empty")]));
      }
      fill();
      return h("aside",{class:"es-rail"},h("div",{class:"es-directory"},
        h("h2",{},annual()?"対象年度":"大会一覧"),
        !annual()?search("大会名で検索",S.finder,v=>{S.finder=v;fill();}):null,list),
        cohort());
    }
    function cohort() {
      const { retention:r, previous } = active();
      return h("section",{class:"es-cohort"}, h("h3",{},"前年からの継続"),
        r.reason ? text("比較保留　"+r.reason) : [
          text("前年 "+asText(previous,"unique_players")+"中"),
          h("div",{},h("b",{},int(r.both))," 人",number(r.rate)?h("strong",{},(r.rate*100).toFixed(1)+"%"):null),
          h("dl",{},h("dt",{},"今年度のみ"),h("dd",{},int(r.current_only)+"人"),
            h("dt",{},"前年度のみ"),h("dd",{},int(r.previous_only)+"人")),
          text(currentGroup()?"両年度とも同じ団体で申し込んだ選手。":"両年度とも申し込んだ選手。所属変更を含みます。")
        ]);
    }
    function title() {
      const m=S.data.selected;
      return annual() ? m.year+"年度　全"+int(m.tournaments)+"大会" : m.name;
    }
    function dateLabel() {
      const m=S.data.selected;
      if (annual()) return m.year+"年4月から"+(m.year+1)+"年3月まで";
      const fy=m.year?m.year+"年度":"年度不明";
      return [m.name.includes(fy)?"":fy,m.date?m.date.replaceAll("-","/")+" 開催":""].filter(Boolean).join("　");
    }
    function headline() {
      return h("div",{class:"es-line es-context"},
        h("div",{},h("small",{},dateLabel()),h("h2",{},title()),currentGroup()?h("b",{},currentGroup().name):null),
        currentGroup()?button("全団体に戻る",()=>openGroup(null),{class:"es-button"}):null,
        provenance(current()));
    }
    function showIssues() {
      const panel=box.querySelector(annual()?".es-annual-unmatched":".es-issues");
      if (!panel) return;
      panel.open=true;
      panel.querySelector("summary").focus();
      panel.scrollIntoView({block:"start"});
    }
    function warningNotes(print=false) {
      const m=current(), data=S.data;
      const lines=[];
      if (data.comparison_moved) lines.push("設定済みの前年大会が別の系列に移動しました。「比較対象と原資料の確認設定」で比較大会を指定し直してください。");
      if (m.unmatched_players) lines.push("選手ID未照合 "+int(m.unmatched_players)+"枠のため、実人数は未確定です。");
      if (m.unknown_fee_entries) lines.push("参加費不明 "+int(m.unknown_fee_entries)+"件を除いた金額です。");
      if (m.unverified_tournaments) lines.push("原資料の全件確認前の大会が"+int(m.unverified_tournaments)+"件あります。");
      if (m.participation_tournaments) lines.push("人数には集計表の"+int(m.participation_tournaments)+"大会を含みます。申込件数と金額は申込システム分のみです。");
      if (annual() && m.participation_ignored) lines.push("重複する参加記録 "+int(m.participation_ignored)+"件は除外しました。");
      if (data.excluded_tournaments) lines.push("全道大会 "+int(data.excluded_tournaments)+"件は対象外です。");
      return lines.length ? h("div",{class:"es-warning"},lines.join(" "),
        !print&&m.unmatched_players>0?button(annual()?"未照合の一覧を開く":"疑義一覧を開く",showIssues,{class:"es-issue-link"}):null) : null;
    }
    function scores() {
      const m=current();
      return h("div",{class:"es-scores",role:"group","aria-label":"台帳の表示指標"},metricKeys.map(key=>{
        const value=metricValue(m,key);
        const c=active().comparisons[key];
        return button([
          h("span",{},label(key)+(key==="known_fee"&&m.unknown_fee_entries?"（既知分）":"")),
          number(value) ? h("span",{},h("b",{},int(value)),METRICS[key][1]) : h("strong",{},asText(m,key)),
          h("small",{},number(c?.delta)?"前年差 "+deltaText(c,key):"比較保留")],
        ()=>{S.metric=key;render();},{"aria-pressed":S.metric===key,"data-key":key,title:c?.reason||METRICS[key][0]});
      }));
    }
    function period(point) {
      if (!point) return "比較先なし";
      if (!point.year) return point.date || "年度不明";
      const repeated = !annual() && S.data.history.filter(m=>m.year===point.year).length>1;
      return point.year+"年度"+(repeated && point.date ? " "+point.date.slice(5).replace("-","/"):"");
    }
    function dataNote(m) {
      if (!m) return "比較先なし";
      if (fromRecords(m)) return "集計表";
      if (!m.closed) return "締切前";
      if (!m.comparable) return "未確認";
      if (S.metric==="known_fee" && m.unknown_fee_entries) return "一部不明";
      return "";
    }
    function trends(target, heading, print=false) {
      const points=target.history, c=target.comparisons[S.metric];
      const max=Math.max(1,...points.map(m=>metricValue(m,S.metric) || 0));
      const record=target.records?.[S.metric];
      return h("section",{class:"es-trends"},h("h3",{},heading),
        number(c.delta) ? h("div",{class:"es-deltas"},"前年差 ",change(c,S.metric),"増減率 ",change(c,S.metric,true)) :
          text("比較保留　"+c.reason),
        h("ol",{},points.map((m,i)=>{
          const now=annual()?m?.year===S.data.year:m?.tournament_id===S.tid;
          const value=metricValue(m,S.metric);
          return h("li",{class:now?"es-now":"",title:m?.name},
            h("span",{},period(S.data.history[i]),m && dataNote(m)?h("small",{},dataNote(m)):null),
            h("span",{class:"es-track","aria-hidden":true},number(value)?h("i",{style:"width:"+(value/max*100)+"%"}):null),
            h("strong",{},asText(m,S.metric)));
        })),
        number(record?.value)?text("確認済み "+record.count+"開催の最大値　"+int(record.value)+unit()):null,
        !print&&annual()&&!S.extended&&S.tab==="overview"&&S.data.years.some(y=>y<S.data.year-1 && y>S.data.year-5)?
          button("過去5年度を表示",()=>{S.extended=true;load();},{class:"es-button"}):null);
    }
    function feeNote() {
      const m=current();
      return fromRecords(m) ? text("集計表には確定申込件数と参加費の記録がありません。") :
        text("保存額 "+asText(m,"saved_fee")+"、設定からの算出額 "+asText(m,"estimated_fee")+"。参加費は入金額ではありません。");
    }
    function breakdown() {
      const { kinds }=active(), total=current().entries;
      if (!kinds) return h("section",{},h("h3",{},"参加記録の内訳"),feeNote(),text("出場所属ごとの内訳は下表のとおりです。"));
      const rows=[["singles","シングルス"],["doubles","ダブルス"],["team","団体戦"]].filter(([key])=>kinds[key]);
      return h("section",{class:"es-kinds"},h("h3",{},"確定申込の内訳"),
        h("div",{},h("b",{},int(total))," 件"),
        total ? [
          h("div",{class:"es-stack","aria-hidden":true},rows.map(([key])=>h("i",{class:"es-"+key,style:"width:"+(kinds[key]/total*100)+"%"}))),
          rows.map(([key,name])=>h("div",{class:"es-kind"},h("i",{class:"es-"+key}),name,h("strong",{},int(kinds[key])+"件"),h("span",{},(100*kinds[key]/total).toFixed(1)+"%"))),
          text("ダブルスは1組、団体戦は1チームで1件です。")
        ] : text("確定した申込はありません。"),feeNote());
    }
    function visibleRows() {
      const key=S.metric, needle=normalize(S.filter);
      const val=g=>({name:g.name,current:metricValue(g.current,key),previous:metricValue(g.previous,key),
        delta:g.comparisons[key].delta,rate:g.comparisons[key].rate,fee:metricValue(g.current,key==="known_fee"?"unique_players":"known_fee")})[S.sort];
      return S.data.groups.filter(g=>(S.group==="all" || g.id===S.group) && normalize(g.name).includes(needle)).sort((a,b)=>{
        const l=val(a), r=val(b);
        if (l==null || r==null) return (l==null)-(r==null);
        return (S.descending?-1:1)*(S.sort==="name"?l.localeCompare(r,"ja"):l-r) || a.name.localeCompare(b.name,"ja");
      });
    }
    function byName(g, action, pressed) {
      return button([h("span",{},g.name),icon("ChevronRight")], action,
        {class:"es-row-name","aria-pressed":pressed,"data-key":"row-"+g.id});
    }
    function sortable(title,key,print) {
      const selected=S.sort===key;
      return h("th",{scope:"col","aria-sort":!print&&selected?(S.descending?"descending":"ascending"):null},
        print?title:button([title,selected?icon(S.descending?"ArrowDown":"ArrowUp"):null],()=>{
          S.descending=selected?!S.descending:key!=="name";
          S.sort=key;
          render();
        },{"data-key":"sort-"+key}));
    }
    function rowInfo(g) {
      const info=[];
      if (annual()&&g.current.date) info.push(g.current.date.replaceAll("-","/"));
      if (annual() && dataNote(g.current)) info.push(dataNote(g.current));
      if (g.current.unknown_fee_entries) info.push("金額不明 "+int(g.current.unknown_fee_entries)+"件");
      return info.length?h("small",{},info.join("　")):null;
    }
    function ledger(rows,print=false) {
      const key=S.metric, secondary=key==="known_fee"?"unique_players":"known_fee";
      if (!rows.length) return text("該当する"+entity()+"がありません。","es-empty");
      return h("table",{class:"es-grid es-ledger","aria-label":entity()+"別の"+label(key)},
        h("thead",{},h("tr",{},[[entity()+"名","name"],[label(key),"current"],["前年度","previous"],["前年差","delta"],["増減率","rate"],[label(secondary),"fee"]]
          .map(([name,field])=>sortable(name,field,print)))),
        h("tbody",{},rows.map(g=>{
          const c=g.comparisons[key];
          return h("tr",{},h("th",{scope:"row"},print?g.name:byName(g,()=>openGroup(g)),rowInfo(g)),
            h("td",{},h("strong",{},asText(g.current,key))),h("td",{},asText(g.previous,key)),
            h("td",{},change(c,key)),h("td",{},change(c,key,true)),h("td",{},asText(g.current,secondary)));
        })));
    }
    function feeDetails(rows) {
      const panel=h("details",{ontoggle:()=>{
        if (!panel.open || panel.children.length>1) return;
        panel.append(table(entity()+"別の参加者数と参加費",
          [entity()+"名","実人数","前年実人数","確定申込","延べ出場","保存額","算出額","既知額","前年既知額","金額不明"],
          rows.map(g=>[g.name,asText(g.current,"unique_players"),asText(g.previous,"unique_players"),asText(g.current,"entries"),
            asText(g.current,"person_slots"),asText(g.current,"saved_fee"),asText(g.current,"estimated_fee"),
            asText(g.current,"known_fee"),asText(g.previous,"known_fee"),asText(g.current,"unknown_fee_entries")])));
      }},h("summary",{},"人数・参加費の詳しい内訳"));
      return panel;
    }
    function groupSearch(fill) {
      return currentGroup()?null:search(entity()+"名で検索",S.filter,v=>{S.filter=v;fill();});
    }
    function overview() {
      const results=h("div",{});
      function fill() {
        const rows=visibleRows();
        results.replaceChildren(ledger(rows),feeDetails(rows));
      }
      fill();
      return h("div",{class:"es-layout"},rail(),h("div",{class:"es-sheet"},
        h("div",{class:"es-scoreboard"},headline(),scores()),
        h("div",{class:"es-inner"},warningNotes(),
          h("div",{class:"es-pair"},trends(active(),label(S.metric)+"の年度推移"),breakdown()),
          h("div",{class:"es-line es-list-head"},h("h3",{},entity()+"別の内訳"),groupSearch(fill)),results)));
    }
    function analysis() {
      const matrix=h("div",{class:"es-matrix"});
      const spot=h("aside",{class:"es-spot",tabindex:"-1","aria-label":entity()+"別の詳細"});
      const counts=h("div",{class:"es-counts"});
      const sort=picker("並び順",[["current",label(S.metric)+"順"],["delta","増加順"],["fall","減少順"],["name","名前順"]],
        S.sort==="delta"&&!S.descending?"fall":S.sort,key=>{
          S.sort=key==="fall"?"delta":key;
          S.descending=key!=="fall"&&key!=="name";
          fill();
        });
      function focus(g,move=false) {
        S.focusId=g?.id||"";
        matrix.querySelectorAll(".es-row-name").forEach(el=>el.setAttribute("aria-pressed",el.dataset.key==="row-"+S.focusId));
        spot.hidden=!g;
        if (!g) return;
        spot.replaceChildren(trends(g,g.name),button(["詳細を見る",icon("ChevronRight")],()=>openGroup(g),{class:"es-button"}));
        if (move && root.matchMedia("(max-width: 900px)").matches) spot.focus();
      }
      function fill() {
        const rows=visibleRows(), key=S.metric;
        const totals=[0,0,0,0];
        let max=0;
        for (const row of rows) {
          const d=row.comparisons[key].delta;
          totals[!number(d)?3:d>0?0:d<0?1:2]++;
          for (const point of row.history) max=Math.max(max,metricValue(point,key)||0);
        }
        counts.replaceChildren(h("div",{},currentGroup()?"選択団体":annual()?"年度全体":"大会全体",h("b",{},asText(current(),key)),change(active().comparisons[key],key)),
          ...["増加","減少","同数","比較保留"].map((name,i)=>h("div",{},name,h("b",{},int(totals[i])),entity())));
        if (!rows.length) {
          matrix.replaceChildren(text("該当する"+entity()+"がありません。","es-empty"));
          focus(null);
          return;
        }
        matrix.replaceChildren(h("table",{class:"es-grid es-heat","aria-label":entity()+"別の推移"},
          h("thead",{},h("tr",{},h("th",{scope:"col"},entity()+"名"),S.data.history.map(m=>
            h("th",{scope:"col",title:m.name},period(m).replace("年度",""),!annual()&&dataNote(m)?h("small",{},dataNote(m)):null)),h("th",{scope:"col"},"前年差"))),
          h("tbody",{},rows.map(g=>h("tr",{},h("th",{scope:"row"},byName(g,()=>focus(g,true),false)),
            g.history.map(m=>{
              const v=metricValue(m,key);
              const level=number(v)?v===0?0:Math.ceil(v/max*6):null;
              return h("td",{class:level===null?"es-na":"es-heat"+level,title:m?m.name+"　"+asText(m,key):"比較先なし"},
                number(v)?int(v):m?asText(m,key):"なし",m && dataNote(m) && (annual() || key==="known_fee")?h("small",{},dataNote(m)):null);
            }),h("td",{},change(g.comparisons[key],key)))))));
        focus(rows.find(g=>g.id===S.focusId)||rows[0]);
      }
      fill();
      return h("section",{class:"es-analysis"},h("div",{class:"es-line"},h("div",{},text(title()),h("h2",{},currentGroup()?currentGroup().name+"の推移":entity()+"別の推移")),
        currentGroup()?button("全団体に戻る",()=>{S.group="all";render();},{class:"es-button"}):null,metricTools()),
        warningNotes(),counts,h("div",{class:"es-explore"},h("div",{},
          h("div",{class:"es-line es-list-head"},h("h3",{},"年度別の"+label(S.metric)+"（"+unit()+"）"),groupSearch(fill),sort),matrix,
          h("div",{class:"es-scale"},"少ない",[0,1,2,3,4,5,6].map(i=>h("i",{class:"es-heat"+i})),"多い　表示範囲の最大値が基準"),
          annual()?text("「なし」は前年度の比較大会が未設定の箇所です。"):null),spot));
    }
    function reportTitle() {
      const target = annual() ? { name: S.data.selected.year + "年度" } : S.data.tournament;
      // フリーワードは氏名等を含み得るので保存名には出さない。
      const scope = currentGroup()?.name || (S.filter ? "絞込" : "");
      return KTTAFiles.title("申込統計", target, scope, label(S.metric));
    }
    function exportCsv() {
      const key=S.metric, rows=visibleRows();
      const raw=(m,k)=>metricValue(m,k)??asText(m,k);
      const matrix=[
        ["集計対象",entity()+"名","資料","指標","単位",...S.data.history.map(period),"前年度","前年差","増減率（%）","比較条件","参加費（円）","金額不明（件）"],
        ...rows.map(g=>{
          const c=g.comparisons[key];
          return [title(),g.name,provenance(g.current).textContent,label(key),unit(),...g.history.map(m=>raw(m,key)),raw(g.previous,key),
            c.delta??"比較保留",number(c.rate)?Number((100*c.rate).toFixed(1)):deltaText(c,key,true),c.reason,
            raw(g.current,"known_fee"),raw(g.current,"unknown_fee_entries")];
        })
      ];
      // 申込団体名などを表計算ソフトで数式として開かせない。
      const csv=matrix.map(row=>row.map(v=>{
        if (number(v)) return String(v);
        const value=String(v??"");
        return '"'+(/^[\s\u0000-\u001f]*[=+@-]/.test(value.normalize("NFKC"))?"'":"")+value.replaceAll('"','""')+'"';
      }).join(",")).join("\r\n");
      const url=URL.createObjectURL(new Blob(["\uFEFF",csv],{type:"text/csv;charset=utf-8"}));
      h("a",{href:url,download:reportTitle()+".csv"}).click();
      root.setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
    function commentary(rows) {
      const key=S.metric, {retention:r,comparisons,previous}=active(), c=comparisons[key];
      const diff=number(c.delta) ? c.delta===0 ? "前年と同じです。" :
        "前年より"+int(Math.abs(c.delta))+unit()+(c.delta>0?"増加。":"減少。") : "比較保留。"+c.reason+"。";
      const findings=[];
      if (!currentGroup()) {
        for (const factor of [1,-1]) {
          let best=0, names=[];
          for (const g of rows) {
            const value=g.comparisons[key].delta;
            if (!number(value) || value*factor<=0 || value*factor<best) continue;
            if (value*factor>best) names=[];
            best=value*factor;
            names.push(g.name);
          }
          if (best) findings.push((factor>0?"最大の増加は":"最大の減少は")+names[0]+(names.length>1?"ほか"+(names.length-1)+entity():"")+"（"+signed(best*factor)+unit()+"）。");
        }
      }
      return h("div",{class:"es-narrative"},h("strong",{},label(key)+"は"+diff)," ",findings.join(" "),
        number(r.rate)?h("div",{},"前年の"+asText(previous,"unique_players")+"中、"+int(r.both)+"人が今年度も申込（継続率 "+(r.rate*100).toFixed(1)+"%）。"):null);
    }
    function report() {
      const rows=visibleRows(), group=currentGroup();
      const date=new Intl.DateTimeFormat("ja-JP",{timeZone:"Asia/Tokyo",dateStyle:"long"}).format(new Date());
      return h("article",{class:"es-report"},
        h("div",{class:"es-line es-issued"},"釧路卓球協会　／　申込集計　会議資料",h("span",{},date+" 作成")),
        h("h2",{},title(),group?"　"+group.name:""),h("div",{class:"es-line"},dateLabel(),provenance(current())),
        S.filter ? text("一覧の絞り込み："+S.filter+"。冒頭の数値と推移は"+(annual()?"年度":"大会")+"全体です。"):null,
        warningNotes(true),commentary(rows),
        h("div",{class:"es-pair"},h("section",{},h("h3",{},"申込状況と前年の比較"),
          h("table",{class:"es-grid es-compare"},h("thead",{},h("tr",{},["指標","対象年度","前年度","前年差","増減率"].map(t=>h("th",{scope:"col"},t)))),
            h("tbody",{},metricKeys.map(key=>h("tr",{},h("th",{scope:"row"},label(key)),h("td",{},asText(current(),key)),
              h("td",{},asText(active().previous,key)),h("td",{},change(active().comparisons[key],key)),h("td",{},change(active().comparisons[key],key,true)))))),
          feeNote()),trends(active(),label(S.metric)+"の推移",true)),
        h("h3",{},entity()+"別の"+label(S.metric)+"　"+int(rows.length)+entity()+
          (!annual()&&rows.some(g=>g.current.person_slots===0)?"（今大会の申込がない団体を含む）":"")),ledger(rows,true),footnote());
    }
    function printReport() {
      if (S.tab==="report") root.print();
      else setTab("report");
    }
    // ブラウザの印刷操作でも明細・操作ボタンは含めない。平常時は帳票のDOMを作らない。
    let originalTitle;
    function beforePrint() {
      if (!alive() || !S.data || box.getAttribute("aria-busy")==="true" || !box.querySelector(".es-toolbar")) return;
      originalTitle ??= doc.title;
      doc.title = reportTitle();
      if (box.querySelector(".es-report")) return;
      const node=report();
      node.classList.add("es-only-print");
      box.append(node);
    }
    function afterPrint() {
      box.querySelector(".es-only-print")?.remove();
      if (originalTitle != null) doc.title = originalTitle;
      originalTitle = undefined;
    }
    root.addEventListener("beforeprint",beforePrint);
    root.addEventListener("afterprint",afterPrint);
    disposePrint=()=>{
      afterPrint();
      root.removeEventListener("beforeprint",beforePrint);
      root.removeEventListener("afterprint",afterPrint);
    };
    function cumulative() {
      const data = S.data.cumulative;
      if (!data) {
        const section = h("section", {}, h("h2", {}, "申込の累積推移"), h("div", {}));
        const body = section.lastElementChild;
        root.queueMicrotask(() => {
          if (alive() && box.contains(section)) loadDetailsInto("cumulative", body, () => section.replaceWith(cumulative()));
        });
        return section;
      }
      if (!data.available) return h("section", {}, h("h2", {}, "申込の累積推移"), text(data && data.reason ? reason(data.reason) : "受付開始日と申込日時の確認後に表示します。", "es-warning"));
      const days = [...new Set(data.series.flatMap(s => s.days.map(d => d.day)))].filter(number).sort((a, b) => a - b);
      if (!days.length) return h("section", {}, h("h2", {}, "申込の累積推移"), text("累積を表示できる受付日がありません。"));
      if (!days.includes(S.day)) S.day = days[days.length - 1];
      const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 720 290"); svg.setAttribute("role", "img"); svg.setAttribute("aria-label", "受付開始からの経過日ごとの累積" + METRICS[S.metric][0]); svg.classList.add("es-curve");
      const max = Math.max(1, ...data.series.flatMap(s => s.days.map(d => number(d[S.metric]) ? d[S.metric] : 0)));
      const colors = ["#07516b", "#b85d31", "#6a5ca5", "#18836f", "#9f4b69"];
      function element(tag, attrs, label) { const e = doc.createElementNS(svg.namespaceURI, tag); Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v)); if (label !== undefined) e.textContent = label; svg.append(e); }
      [0, .25, .5, .75, 1].forEach(n => { const y = 244 - n * 220; element("line", { x1: 64, y1: y, x2: 700, y2: y, stroke: "#cbd2db" }); element("text", { x: 57, y: y + 5, "text-anchor": "end", fill: "#5c6068", "font-size": 13 }, int(Math.round(max * n))); });
      const x = day => 64 + (day - days[0]) / Math.max(1, days[days.length - 1] - days[0]) * 636;
      data.series.forEach((s, i) => {
        // 未確定値の前後を線でつなぐと、存在しない推移に見えるため区間を分ける。
        let points = [];
        const flush = () => { if (points.length) element("polyline", { points: points.join(" "), fill: "none", stroke: colors[i % colors.length], "stroke-width": 3 }); points = []; };
        s.days.forEach(d => { if (!number(d[S.metric])) { flush(); return; } points.push(x(d.day) + "," + (244 - d[S.metric] / max * 220)); }); flush();
      });
      element("line", { x1: x(S.day), y1: 24, x2: x(S.day), y2: 244, stroke: "#8a6510", "stroke-dasharray": "4 4" });
      element("text", { x: 64, y: 278, fill: "#14294a", "font-size": 14 }, days[0] + "日目"); element("text", { x: 700, y: 278, "text-anchor": "end", fill: "#14294a", "font-size": 14 }, days[days.length - 1] + "日目");
      const selected = data.series.map(s => ({ ...s, point: s.days.find(d => d.day === S.day) }));
      return h("section", {}, h("h2", {}, "申込の累積推移"), text(data.label || "確認できた申込日時から再計算した現在状態の累積です。"),
        h("label", { class: "es-day", for: "es-day" }, "受付開始から", h("input", { id: "es-day", type: "range", min: days[0], max: days[days.length - 1], value: S.day, oninput: e => { S.day = Number(e.target.value); const focused = doc.activeElement; render(); if (focused && focused.id === "es-day") box.querySelector("#es-day").focus(); } }), h("output", { for: "es-day" }, S.day + "日目")),
        svg, h("ul", { class: "es-legend" }, data.series.map((s, i) => h("li", {}, h("i", { style: "background:" + colors[i % colors.length], "aria-hidden": "true" }), s.year ? s.year + "年度" : s.name))),
        table(S.day + "日目の累積（全体）", ["年度・大会", METRICS[S.metric][0], "金額不明件数"], selected.map(s => [s.name, s.point ? (number(s.point[S.metric]) ? int(s.point[S.metric]) + unit() : "未確定") : "この日の記録なし", s.point ? int(s.point.unknown_fee_entries) : "記録なし"])),
        text("受付推移は全体を表示します。空欄・未確認の日を0件として補完しません。"));
    }
    // 申込と選手の明細などを、該当欄を開いたときに取得する。統計の初期表示で全明細を読み込まない。
    function lazyPanel(part, label, readRows, create, className) {
      const heading = h("summary", {});
      const body = h("div", {});
      const updateHeading = rows => { heading.textContent = label + (rows ? "（" + rows.length + (part === "appearances" ? "人" : "行") + "）" : ""); };
      updateHeading(readRows());
      const panel = h("details", { class: className, ontoggle: () => {
        if (!panel.open || !alive() || !box.contains(panel) || body.childNodes.length) return;
        loadDetailsInto(part, body, () => {
          const rows = readRows();
          updateHeading(rows);
          body.replaceChildren(create(rows));
        });
      } }, heading, body);
      return panel;
    }
    function details() {
      const data = S.data;
      const filtered = rows => rows && (S.group === "all" ? rows : rows.filter(r => r.group_id === S.group));
      return h("section", { class: "es-details" }, h("h2", {}, "集計の根拠と全明細"),
        lazyPanel("details", "申込明細", () => filtered(data.normalized_entries), (entries) => h("div", {}, text("1申込に参加費1つ。複は1組、団体は1チーム。取消・却下・承認待ちは集計対象外です。"), table("申込単位の明細", ["申込ID", "申込団体", "種目", "区分", "状態", "申込日", "保存額", "算出額", "金額区分", "確認事項"], entries.map(e => [e.id, e.group_name, e.event, e.division, status(e.status), e.applied_at || "未確認", number(e.saved_fee) ? int(e.saved_fee) : "", number(e.estimated_fee) ? int(e.estimated_fee) : "", number(e.saved_fee) ? "保存" : number(e.estimated_fee) ? "算出" : "不明", checks(e.checks)])))),
        lazyPanel("details", "選手明細", () => filtered(data.people), (people) => h("div", {}, text("選手×出場枠で1行。参加費を各選手へ複製しません。"), table("氏名と所属を分離した選手明細", ["申込ID", "申込団体", "選手ID", "氏名", "かな", "出場所属", "支部", "性別", "種目", "区分", "状態", "修正"], people.map(p => [p.entrant_id || p.entry_id, p.group_name, playerNumber(p) || "未照合", h("strong", { class: "es-player-name" }, p.name || "未登録"), p.furigana, p.team, p.region, genderLabel(p.gender), p.event, p.division || p.category, status(p.status), button("修正", () => editPerson(p), { class: "es-button" })])))),
        lazyPanel("details", "疑義一覧", () => {
          if (!data.issues || S.group === "all") return data.issues;
          const ids = new Set(filtered(data.normalized_entries).map(entry => entry.id));
          return data.issues.filter(issue => ids.has(issue.entrant_id));
        }, (issues) => issues.length ? table("対象外・要確認の申込", ["申込ID", "団体", "種目", "状態", "確認事項", "修正する選手"], issues.map(i => [i.entrant_id, i.group_name, i.event, status(i.status), checks(i.checks), h("div", { class: "es-issue-actions" }, i.people.map(p => button((p.name || "未登録選手") + "を修正", () => editPerson({ ...p, entrant_id: i.entrant_id }), { class: "es-button" })))])) : text("疑義はありません。"), "es-issues"));
    }
    function checks(items) { return (items || []).map(x => typeof x === "string" ? x : x.message || x.detail || x.type || x.code || "要確認").join("、"); }
    function appearances() {
      const records = fromRecords(S.data.selected);
      const readRows = () => S.data.player_appearances?.filter(p => S.group === "all" || p.group_ids.includes(S.group));
      return lazyPanel("appearances", records ? "選手別・同大会の参加回数" : "選手別・同大会の確定申込回数", readRows, rows => h("div", {},
        text(records ? "出典: " + SOURCE_LABEL + "。選手DBに無い人と同姓同名は、氏名が同じなら1人として数えます。" : "選択した開催回までの登録データを選手IDで集計。同一開催回の複数種目は1回です。確定申込に基づく回数で、当日の実出場・欠場を確定したものではありません。"),
        S.data.appearance_unlinked ? text("ID未照合 " + int(S.data.appearance_unlinked) + "枠は集計対象外です。", "es-warn-text") : null,
        table("選手別の出場履歴", ["選手番号", "氏名", "かな", S.group === "all" ? "通算" : "選択団体／通算", "出場年度・開催回"], rows.map(p => [playerNumber(p), h("strong", {class:"es-player-name"}, p.name), p.furigana, S.group === "all" ? p.count + "回" : (p.group_counts[S.group] || 0) + "回／" + p.count + "回", p.tournaments.map(t => (t.year ? t.year + "年度 · " : "") + t.name).join(" ／ ")]))), "es-appearances");
    }
    function definitions() {
      const entries = Object.entries(S.data.definitions || {});
      const labels = { groups: "申込団体", participants: "実人数", fees: "参加費" };
      return h("details", { class: "es-definitions" }, h("summary", {}, "集計の定義・比較条件"),
        h("dl", {}, entries.map(([key, value]) => [h("dt", {}, METRICS[key] ? METRICS[key][0] : labels[key] || key), h("dd", {}, typeof value === "string" ? value : value.description || value.label || "要確認")])),
        text("増減率＝（当年−前年）÷前年×100。前年0・未確認・未照合・金額不明は比較を保留します。最多は登録済みの同一大会の比較可能な記録内で判定します。"));
    }
    function settings() {
      const values = S.data.settings || {}, t = S.data.tournament;
      const state = h("select", { id: "es-status" }, Object.entries(DATA_STATUS).map(([key, label]) => h("option", { value: key, selected: values.data_status === key }, label)));
      const series = h("input", { id: "es-series", type: "text", maxlength: "100", list: "es-series-list", value: values.series_key || S.data.selected_series || "" });
      const seriesOptions = h("datalist", { id: "es-series-list" }, S.data.series.filter(s => s.key !== S.data.selected_series).map(s => h("option", { value: s.key }, s.name)));
      const start = h("input", { id: "es-start", type: "date", value: values.registration_start || "" });
      const verified = h("input", { id: "es-verified", type: "checkbox", checked: values.dates_verified === true });
      const previous = h("select", { id: "es-previous" }, h("option", { value: "" }, "比較大会なし"), S.data.tournaments.filter(x => x.id !== S.tid && number(t.year) && x.year === t.year - 1).map(x => h("option", { value: x.id, selected: x.id === values.previous_tournament_id }, x.name)));
      const message = text("", "es-form-message"); message.setAttribute("role", "status");
      const form = h("form", { class: "es-settings-grid", onsubmit: async e => {
        e.preventDefault(); if (S.saving) return; S.saving = true; save.disabled = true; message.textContent = "保存しています…";
        try {
          const result = await root.TT.api.put(path("/settings"), { data_status: state.value, series_key: series.value.trim(), registration_start: start.value, dates_verified: verified.checked, previous_tournament_id: previous.value || null });
          if (!alive()) return;
          if (!result || result.error) throw new Error(result && result.error || "保存できませんでした。");
          S.saving = false; await load();
        } catch (err) { if (alive()) { message.textContent = err.message; message.setAttribute("role", "alert"); } }
        finally { S.saving = false; save.disabled = false; }
      } }, h("label", { for: "es-status" }, "原資料の状態", state), h("label", { for: "es-series" }, "大会名の紐づけ", series, seriesOptions,
        h("small", {}, "名称が変わった大会は、既存の大会名と同じ名称を入力して保存します。")), h("label", { for: "es-previous" }, "前年度の比較大会", previous), h("label", { for: "es-start" }, "受付開始日", start), h("label", { class: "es-check", for: "es-verified" }, verified, "実際の申込日時を原資料で確認済み"));
      const save = h("button", { type: "submit", class: "es-button", disabled: S.saving }, "比較条件を保存"); form.append(save, message);
      return h("details", { class: "es-settings" }, h("summary", {}, "比較対象と原資料の確認設定"), text((t.closed ? "締切後" : "締切前") + " · " + (DATA_STATUS[values.data_status] || "原資料未確認")), text("全件確認済みへの変更は、申込原資料の全件性を実際に確認した大会だけに行ってください。結果資料だけの復元は比較に使いません。"), form);
    }
    function download(tail, label, group) {
      // 通常のGETと同じ管理者認証・セッションを保つ既存ダウンロード処理を使う。
      const app = typeof A !== "undefined" ? A : root.A; // eslint-disable-line no-undef
      return app.downloadAuthedFile(path(tail), KTTAFiles.file(label, S.data.tournament, "xlsx", group));
    }
    async function showCorrectionPreview(changes, target) {
      target.replaceChildren(text("変更内容を確認しています…"));
      const requestId = S.requestId;
      const visible = () => alive() && requestId === S.requestId && box.contains(target);
      try {
        const [result] = await Promise.all([root.TT.api.post(path("/corrections"), { changes, preview: true }), ensurePart("details")]);
        if (!visible()) return;
        if (!result || result.error) throw new Error(result && result.error || "変更内容を確認できませんでした。");
        const approved = result.changes;
        if (!Array.isArray(approved) || !approved.length) { target.replaceChildren(text("適用する変更はありません。")); return; }
        const apply = button("確認した変更を適用", async () => {
          apply.disabled = true;
          try {
            const out = await root.TT.api.post(path("/corrections"), { changes: approved, preview: false });
            if (!alive()) return;
            if (!out || out.error) throw new Error(out && out.error || "適用できませんでした。");
            await load();
          } catch (err) { if (alive()) { target.append(text(err.message, "es-warning")); apply.disabled = false; } }
        }, { class: "es-button es-primary" });
        const entriesById = new Map(S.data.normalized_entries.map(entry => [entry.id, entry]));
        target.replaceChildren(h("h3", {}, "適用前の変更確認"), text("表示した申込と版番号の変更だけを適用します。版が変わっている場合は再読み込みしてください。"),
          table("適用する変更", ["申込ID", "対象", "項目", "変更前", "変更後"], approved.flatMap(change => {
            const preview = (result.preview_changes || []).find(p => p.entrant_id === change.entrant_id && p.slot === change.slot);
            const entry = entriesById.get(change.entrant_id);
            const person = entry && entry.people.find(p => p.slot === change.slot);
            const display = v => v === null || v === undefined || v === "" ? "空欄" : String(v);
            const keys = new Set(Object.keys(change.fields || {}));
            if (preview && preview.before && preview.after) Object.keys(FIELD_LABELS).forEach(key => {
              if (preview.before[key] !== preview.after[key]) keys.add(key);
            });
            return [...keys].map(key => {
              const next = (change.fields || {})[key];
              const before = key === "player_id" ? playerNumber(preview && preview.before) || playerNumber(person) : preview && preview.before && Object.prototype.hasOwnProperty.call(preview.before, key) ? preview.before[key] : key === "fee" ? entry && entry.saved_fee : key === "division" ? entry && entry.division : person && person[key];
              const after = key === "player_id" ? next !== undefined ? next : preview && preview.after && preview.after.player_id ? playerNumber(preview.after) : "" : preview && preview.after && Object.prototype.hasOwnProperty.call(preview.after, key) ? preview.after[key] : next;
              return [change.entrant_id, SLOT_LABELS[change.slot] || change.slot, FIELD_LABELS[key] || key, key === "gender" ? genderLabel(before) : display(before), key === "gender" ? genderLabel(after) : display(after)];
            });
          })), apply, button("適用せず閉じる", () => target.replaceChildren(), { class: "es-button" }));
      } catch (err) { if (visible()) target.replaceChildren(text(err.message, "es-warning")); }
    }
    const FIELD_LABELS = { name: "氏名", furigana: "かな", team: "出場所属", region: "支部", gender: "性別", division: "料金区分", player_id: "選手ID", fee: "保存額（円）" };
    const SLOT_LABELS = { player: "選手", partner: "相方", "member:0": "団体メンバー1" };
    function editPerson(p, linkOnly = false) {
      const area = box.querySelector("#es-correction-preview");
      const entry = S.data.normalized_entries.find(e => e.id === p.entrant_id || e.id === p.entry_id);
      if (!entry || !p.slot) { area.replaceChildren(text("修正対象の枠を特定できません。再読み込みしてください。", "es-warning")); return; }
      const inputs = {};
      const form = h("form", { class: "es-settings-grid", onsubmit: e => {
        e.preventDefault(); const fields = {};
        Object.entries(inputs).forEach(([key, input]) => {
          const original = key === "division" ? entry.division : key === "fee" ? entry.saved_fee : key === "player_id" ? playerNumber(p) : p[key];
          const next = key === "fee" ? (input.value === "" ? null : Number(input.value)) : input.value.trim();
          if (String(next === null ? "" : next) !== String(original === null || original === undefined ? "" : original)) fields[key] = next;
        });
        if (!Object.keys(fields).length) return;
        showCorrectionPreview([{ entrant_id: entry.id, slot: p.slot, version: entry.version, fields }], area);
      } });
      Object.entries(FIELD_LABELS).forEach(([key, label]) => {
        if (linkOnly && key !== "player_id") return;
        if (p.player_id && (key === "name" || key === "furigana")) return;
        // 申込全体に属する項目は、同じ料金を複数の選手から編集させない。
        if ((key === "fee" || key === "division") && p.slot !== "player" && p.slot !== "member:0") return;
        const id = "es-edit-" + key, original = key === "division" ? entry.division : key === "fee" ? entry.saved_fee : key === "player_id" ? playerNumber(p) : p[key];
        const input = key === "gender" ? h("select", { id }, [["", "未設定"], ["male", "男子"], ["female", "女子"], ["mixed", "混合"]].map(([value, label]) => h("option", { value, selected: value === original }, label))) : h("input", { id, type: key === "fee" ? "number" : "text", value: original === null || original === undefined ? "" : original, ...(key === "fee" ? { min: "0", step: "1", max: "10000000" } : {}) });
        inputs[key] = input; form.append(h("label", { for: id }, label, input));
      });
      form.append(h("button", { class: "es-button", type: "submit" }, "変更内容を確認"), button("閉じる", () => area.replaceChildren(), { class: "es-button" }));
      let searchPanel = null;
      if (linkOnly) {
        const query = h("input", { type:"search", value:p.name || "", "aria-label":"氏名または選手番号で候補を検索" });
        const message = h("p", { class:"es-note", role:"status" });
        const hits = h("ul", { class:"es-link-candidates" });
        searchPanel = h("section", { class:"es-link-search" }, h("label", {}, "選手候補を探す", query), button("検索", async () => {
          const q = query.value.trim();
          if (q.length < 2) { message.textContent = "氏名または選手番号を2文字以上入力してください。"; hits.replaceChildren(); return; }
          message.textContent = "候補を検索しています。"; hits.replaceChildren();
          try {
            const results = await root.TT.api.get("/api/players?search=" + encodeURIComponent(q));
            if (!alive() || !area.contains(searchPanel)) return;
            if (!Array.isArray(results)) throw new Error(results && results.error || "検索できませんでした。");
            const candidates = results.filter(x => !x.merged_into).slice(0, 20);
            message.textContent = candidates.length ? "氏名と所属を確認して選んでください。" : "候補がありません。選手DBの登録内容を確認してください。";
            hits.replaceChildren(...candidates.map(x => h("li", {}, button((x.name || "氏名未登録") + " / " + (root.TT.playerTeamLabel(x) || "所属未登録") + " / No." + (x.player_no || "なし"), () => {
              inputs.player_id.value = x.player_no || x.id;
              message.textContent = (x.name || "選手") + "（No." + (x.player_no || "なし") + "）を選択しました。変更内容を確認してから適用してください。";
            }, { class:"es-button" }))));
          } catch (err) { if (alive() && area.contains(searchPanel)) message.textContent = err.message; }
        }, { class:"es-button" }), message, hits);
      }
      area.replaceChildren(...[h("h3", {}, (p.name || "選手") + (linkOnly ? "の選手IDを紐づける" : "の修正")),
        linkOnly ? text("氏名と大会当時の所属が一致する選手だけ紐づけできます。候補が違う場合は選手DBと申込内容を確認してください。") : p.player_id ? text("紐づけ済み選手の氏名・かなは選手DBで修正してください。変更はこの選手IDに紐づく過去の統計明細にも反映されます。") : null,
        linkOnly ? searchPanel : text("金額は申込単位です。ダブルス・団体でも1申込に1つの保存額を設定します。"), form].filter(Boolean));
      (linkOnly ? searchPanel.querySelector("input") : inputs.name || inputs.team).focus();
    }
    // 統計の修正用Excelを出し入れする。編集を適用する前に、元の申込との差分を確認できるようにする。
    function correctionTools() {
      const file = h("input", { type: "file", accept: ".xlsx", "aria-label": "修正用Excelを選ぶ", onchange: async e => {
        const source = e.target.files[0]; if (!source) return;
        const target = box.querySelector("#es-correction-preview"); target.replaceChildren(text("修正用Excelを確認しています…"));
        try {
          const data = new FormData(); data.append("file", source);
          const api = root.TT.api, headers = { ...api._headers() }; delete headers["Content-Type"]; delete headers["content-type"];
          const response = await root.fetch((api.baseUrl || "") + path("/corrections/read"), { method: "POST", credentials: "same-origin", headers, body: data });
          const result = await response.json(); if (!alive()) return;
          if (!response.ok || result.error) throw new Error(result.error || "修正用Excelを読み込めませんでした。");
          await showCorrectionPreview(result.changes, target);
        } catch (err) { if (alive()) target.replaceChildren(text(err.message, "es-warning")); }
        finally { file.value = ""; }
      } });
      return h("section", { class: "es-corrections" }, h("details", {}, h("summary", {}, "名簿・参加費を修正する"), text("選手IDが紐づく氏名・かなは選手DBで修正します。申込明細の変更は確認後に適用します。"),
        h("div", { class: "es-actions" }, button("修正用Excelを取得", () => download("/corrections.xlsx", "申込統計修正用"), { class: "es-button" }), doc.documentElement.dataset.operatorRole === "owner" ? h("label", { class: "es-file" }, "修正用Excelを読み込む", file) : null)), h("div", { id: "es-correction-preview", role: "region", "aria-label": "修正内容の確認" }));
    }
    // 取り込み・取り消し・対応づけはモーダルで行い、閉じたら数字を読み直す
    function openRecords() { return root.ParticipationUI && root.ParticipationUI.open({ onClose: () => { if (alive()) load(); } }); }
    function sourceNote() {
      const p = S.data.participation || {};
      const notes = [];
      if (p.origin === "participation") notes.push(text(p.virtual ? "この大会はアプリの大会一覧に無いため、" + SOURCE_LABEL + "をそのまま表示しています。" : "この大会は申込システムの確定申込が無いため、対応づけた" + SOURCE_LABEL + "で人数を表示しています。", "es-source"));
      else if (p.ignored) notes.push(text("この大会には確定申込があるため申込だけを数えています。対応づけた参加記録 " + int(p.ignored) + "件は数えていません（二重計上を防ぐため）。"));
      // 申込が0の大会は、参加記録を対応づけていないだけのことがある(大会名からは自動で決めない)
      const unlinked = p.unlinked;
      if (p.origin === "entries" && !p.linked && unlinked && S.data.selected.entries === 0) notes.push(text("この大会の参加記録を取り込んである場合は、下のボタンから対応づけると人数が出ます（未対応の参加記録 " + int(unlinked) + "大会）。", "es-source"));
      if (doc.documentElement.dataset.operatorRole === "owner") notes.push(h("p", { class: "es-actions" }, button("年度の参加記録（取り込み・対応づけ）", openRecords, { class: "es-button" })));
      return h("div", { class: "es-records" }, notes);
    }
    function annualUnmatched() {
      const data=S.data;
      if (!data.selected.unmatched_players) return null;
      return lazyPanel("unmatched","選手ID未照合の一覧",()=>data.unmatched_entries,rows=>
        table("選手ID未照合の申込枠",["大会","申込ID","種目","氏名","かな","出場所属","対象"],rows.map(r=>[
          r.tournament_name,r.entrant_id,r.event,h("strong",{class:"es-player-name"},r.name||"氏名未登録"),r.furigana,r.team,
          button("紐づける",()=>switchScope("tournament",r.tournament_id,{entrant_id:r.entrant_id,slot:r.slot}),
            {class:"es-button","aria-label":r.name+"・"+r.tournament_name+"の選手IDを紐づける"})
        ])),"es-annual-unmatched");
    }
    function footnote() {
      return text(annual()?"年度の実人数は複数大会への申込を1人とします。延べ出場は種目ごとの人数です。":
        "同じ選手が複数種目に申し込んでも実人数は1人です。延べ出場は種目ごとの人数、参加費は入金額ではありません。");
    }
    function render() {
      const focusKey=box.contains(doc.activeElement)?doc.activeElement.dataset.key:null;
      const data=S.data, records=fromRecords(data.selected);
      const nodes=[toolbar()];
      if (S.tab==="report") {
        nodes.push(report());
      } else if (S.tab==="cumulative") {
        nodes.push(h("div",{class:"es-analysis"},headline(),metricTools(),cumulative()));
      } else {
        nodes.push(S.tab==="overview"?overview():analysis(),footnote());
        if (annual()) {
          nodes.push(annualUnmatched());
          if (doc.documentElement.dataset.operatorRole==="owner") nodes.push(sourceNote());
        } else {
          nodes.push(sourceNote(),appearances());
          if (!records) nodes.push(details(),correctionTools(),settings());
          nodes.push(definitions());
        }
      }
      box.replaceChildren(...nodes.filter(Boolean));
      if (focusKey) restoreFocus(focusKey);
    }
    function restoreFocus(focusKey) {
      Array.from(box.querySelectorAll("[data-key]")).find(el=>el.dataset.key===focusKey)?.focus({preventScroll:true});
    }
    function openPendingEdit() {
      const pending = S.pendingEdit;
      S.pendingEdit = null;
      const area = box.querySelector("#es-correction-preview");
      if (!area) return;
      area.scrollIntoView({ block: "center" });
      loadDetailsInto("details", area, () => {
        const target = S.data.people.find(p => (p.entrant_id || p.entry_id) === pending.entrant_id && p.slot === pending.slot);
        if (target) editPerson(target, true);
        else area.replaceChildren(text("修正対象の枠を特定できません。再読み込みしてください。", "es-warning"));
      });
    }
    root.queueMicrotask(load);
    return box;
  }
  root.EntryStatistics = { mount, stop };
})(typeof window !== "undefined" ? window : globalThis);
