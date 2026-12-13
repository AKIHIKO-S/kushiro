// 管理者向け申込統計。数値・比較可否は統計APIを正本とし、画面で欠損を0に補完しない。
(function (root) {
  "use strict";
  const doc = root.document;
  const METRICS = { unique_players: ["参加者の実人数", "人"], entries: ["確定申込件数", "件"], person_slots: ["延べ出場人数", "人"], known_fee: ["確認できる参加費", "円"] };
  const METRIC_BUTTONS = { unique_players: "実人数", entries: "申込件数", person_slots: "延べ出場", known_fee: "参加費" };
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
  const assetVersion = doc.currentScript ? new URL(doc.currentScript.src, root.location.href).search : "";
  let generation = 0, disposeWidgets, uiModule;
  function loadUI() {
    if (!uiModule) uiModule = import("/admin/entry-statistics-ui.js" + assetVersion).catch(error => {
      uiModule = null;
      throw error;
    });
    return uiModule;
  }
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
    if (disposeWidgets) disposeWidgets();
    disposeWidgets = null;
  }
  function mount(options) {
    stop();
    const token = generation;
    const widgets = [];
    const clearWidgets = () => widgets.splice(0).forEach(dispose => dispose());
    disposeWidgets = clearWidgets;
    const query=new URLSearchParams(root.location.search);
    const S = { tid: options.tournamentId || "", mode:query.get("stats")==="annual"?"annual":"tournament",
      annualYear:/^\d{4}$/.test(query.get("fy") || "")?query.get("fy"):"", requestId:0, pendingEdit:null, data: null, tab: "overview", metric: "unique_players", group: "all", day: null, saving: false, preview: null, teamSort: null, teamDetails: false };
    function rememberMode() {
      const url=new URL(root.location.href);
      if(S.mode==="annual") {url.searchParams.set("stats","annual");url.searchParams.set("fy",S.annualYear);}
      else {url.searchParams.delete("stats");url.searchParams.delete("fy");}
      root.history.replaceState(root.history.state,"",url);
    }
    const box = h("section", { class: "es-page", "aria-label": "申込統計", "aria-busy": "true" }, text("統計を読み込んでいます…", "es-loading"));
    const alive = () => token === generation && box.isConnected;
    function withHero(fallback, component, props) {
      const slot = h("div", { class: "es-ui-slot" }, fallback);
      // 二重のフレーム待ちで、標準操作欄を先に描画してから追加部品を読み込む。
      root.requestAnimationFrame(() => root.requestAnimationFrame(() => {
        if (!alive() || !box.contains(slot)) return;
        loadUI().then(ui => {
          if (!alive() || !box.contains(slot)) return;
          const upgrade = () => {
            if (!alive() || !box.contains(slot)) return;
            if (fallback.contains(doc.activeElement)) {
              fallback.addEventListener("focusout", () => root.requestAnimationFrame(upgrade), { once: true });
              return;
            }
            const view = h("div", { class: "es-hero-widget", hidden: true });
            slot.append(view);
            try {
              widgets.push(ui[component](view, props));
              fallback.hidden = true;
              view.hidden = false;
            } catch {
              view.remove();
            }
          };
          upgrade();
        }).catch(() => { /* 追加部品が読み込めない間は標準操作欄を使える。 */ });
      }));
      return slot;
    }
    const path = tail => "/api/admin/entry-statistics/" + encodeURIComponent(S.tid) + tail;
    const currentGroup = () => S.group === "all" ? null : S.data.groups.find(g => g.id === S.group);
    const current = () => currentGroup() ? currentGroup().current : S.data.selected;
    const prior = () => currentGroup() ? currentGroup().previous : S.data.previous;
    const history = () => currentGroup() ? currentGroup().history : S.data.history;
    const comparisons = () => currentGroup() ? currentGroup().comparisons : S.data.comparisons;
    const value = (m, metric = S.metric) => amount(m, metric);
    const unit = () => METRICS[S.metric][1];
    const partFields = {
      details: ["normalized_entries", "people", "issues"],
      appearances: ["player_appearances", "appearance_unlinked"],
      cumulative: ["cumulative"],
    };
    let partRequests = new Map();
    function statisticsUrl(part) {
      const query = new URLSearchParams({ part });
      if (S.tid) query.set("tournament_id", S.tid);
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
          if (!result || result.error || result.selected_id !== data.selected_id ||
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
      const requestId = ++S.requestId;
      box.setAttribute("aria-busy", "true");
      try {
        const data = await root.TT.api.get(S.mode === "annual"
          ? "/api/admin/entry-statistics?scope=annual" + (S.annualYear ? "&year=" + encodeURIComponent(S.annualYear) : "")
          : statisticsUrl("summary"));
        if (!alive() || requestId !== S.requestId) return;
        if (!data || data.error) throw new Error(data && data.error || "統計を取得できませんでした。");
        partRequests = new Map();
        S.data = data; S.tid = data.selected_id || S.tid;
        if (S.mode === "annual") S.annualYear = String(data.year);
        else S.group = data.groups.some(g => g.id === S.group) ? S.group : "all";
        rememberMode();
        S.preview = null; render();
        if (S.pendingEdit) openPendingEdit();
      } catch (e) {
        if (!alive() || requestId !== S.requestId) return;
        clearWidgets();
        box.replaceChildren(h("h1", {}, "申込・参加費の統計"), text(e.message || "通信できませんでした。", "es-warning"), button("もう一度読み込む", load, { class: "es-button" }));
      } finally { if (alive() && requestId === S.requestId) box.setAttribute("aria-busy", "false"); }
    }
    function controls() {
      const data = S.data;
      const selectedSeries = data.series.find(s => s.key === data.selected_series);
      const series = data.series.map(s => ({ id: s.key, name: s.name + "（" + s.tournaments.length + "回）" }));
      const editions = selectedSeries ? selectedSeries.tournaments : [];
      const years = editions.map(t => ({ id: t.id,
        name: (t.year ? t.year + "年度" : "年度不明") + (t.date ? " · " + Number(t.date.slice(5, 7)) + "月" + Number(t.date.slice(8, 10)) + "日" : "") +
          (editions.filter(x => x.year === t.year && x.date === t.date).length > 1 ? " · " + t.name : "") }));
      const onYear = id => { if (id && id !== S.tid) root.location.hash = "#statistics/" + encodeURIComponent(id); };
      const onSeries = key => {
        const chosen = data.series.find(s => s.key === key);
        if (chosen) onYear(chosen.tournaments[0].id);
      };
      const groupLabel = fromRecords(data.selected) ? "所属（集計表）" : "申込団体";
      const groups = data.groups.map(({id,name}) => ({id,name}));
      const groupDisabled = S.tab === "cumulative" || !groups.length;
      const allGroups = [{ id: "all", name: "すべてのチーム" }, ...groups];
      const filterGroup = id => selectGroup(id === "all" ? null : id, true);
      const options = (items, selected) => items.map(item => h("option", { value: item.id, selected: item.id === selected }, item.name));
      const fallback = h("div", { class: "es-filter-fields" },
        h("label", { for: "es-series-select" }, "大会名", h("select", { id: "es-series-select", onchange: e => onSeries(e.target.value) }, options(series, data.selected_series))),
        h("label", { for: "es-tournament" }, "年度・開催回", h("select", { id: "es-tournament", onchange: e => onYear(e.target.value) }, options(years, S.tid))),
        h("label", { for: "es-group" }, groupLabel, h("select", { id: "es-group", disabled: groupDisabled,
          onchange: e => filterGroup(e.target.value) }, options(allGroups, S.group))));
      return h("div", { class: "es-controls" }, withHero(fallback, "mountFilters", {
        series, seriesId: data.selected_series, onSeries, years, yearId: S.tid, onYear, groups: allGroups,
        groupId: S.group === "all" ? null : S.group, onGroup: filterGroup, groupLabel, groupDisabled,
      }),
        h("div", { class: "es-metrics", role: "group", "aria-label": "集計する指標" }, Object.keys(METRICS).map(key => button(METRIC_BUTTONS[key], () => { S.metric = key; render(); }, { "aria-pressed": S.metric === key, disabled: S.tab === "cumulative" && key === "person_slots", title: S.tab === "cumulative" && key === "person_slots" ? "延べ出場の受付推移は記録されていません" : null }))),
        button("再読み込み", load, { class: "es-button" }));
    }
    function nav() {
      return h("nav", { class: "es-subnav", "aria-label": "統計の詳細" }, [["overview", "全体比較"], ["teams", "チーム別"], ["cumulative", "受付推移"]].map(([key, label]) => button(label, () => {
        S.tab = key; if (key === "cumulative") { S.group = "all"; if (S.metric === "person_slots") S.metric = "entries"; } render();
      }, { "aria-current": S.tab === key ? "page" : null })));
    }
    function overview() {
      const m = current(), comparison = comparisons()[S.metric], previous = prior();
      const scope = S.group === "all" ? "全体" : currentGroup().name;
      const record = S.data.records[S.metric];
      return h("section", {},
        h("div", { class: "es-report-top" }, h("div", {}, text(m.name + " · " + scope + " · " + METRICS[S.metric][0]),
          h("p", { class: "es-big" }, h("strong", {}, value(m)), number(m[S.metric]) ? h("small", {}, unit()) : null),
          fromRecords(m) ? text("出典: " + SOURCE_LABEL + (NOT_RECORDED[S.metric] ? "。この項目は記録にありません。" : "。同じ氏名は1人、延べは人×種目。"), "es-source") : text(S.metric === "unique_players" ? "同じ人の複数種目を選手IDで重複除去。" : S.metric === "entries" ? "単は1人・複は1組・団体は1チームを各1件。" : S.metric === "person_slots" ? "確定申込の選手×出場枠の延べ人数。" : "保存額＋算出額。不明分は含みません。")),
          h("div", { class: "es-comparison" }, text("前年の比較大会からの増減"), h("strong", {}, comparison && number(comparison.delta) ? signed(comparison.delta) + unit() : "比較保留"),
            text(comparison && number(comparison.rate) ? rate(comparison.rate) + "（増減率）" : reason(comparison && comparison.reason)),
            previous ? text(previous.name + " · " + value(previous) + (number(previous[S.metric]) ? unit() : "") + (fromRecords(previous) ? "（" + SOURCE_LABEL + "）" : "")) : null)),
        S.group === "all" && record ? text(record.reason ? reason(record.reason) : "比較可能な登録" + record.count + "回の中の最高 " + int(record.value) + unit(), "es-record") : null,
        money(m),
        h("div", { class: "es-grid" }, trends(), teamList()));
    }
    function money(m) {
      return h("section", { class: "es-money", "aria-label": "参加費と人数の内訳" }, [["保存額", m.saved_fee, "円"], ["設定から算出", m.estimated_fee, "円"], ["金額不明", m.unknown_fee_entries, "件"], ["確定申込", m.entries, "件"], ["延べ出場", m.person_slots, "人"], ["ID未照合", m.unmatched_players, "枠"]].map(([label, n, u]) =>
        h("p", { class: label === "設定から算出" && n > 0 || label === "金額不明" && n > 0 ? "es-warn-text" : null }, label, h("b", {}, number(n) ? int(n) + u : fromRecords(m) ? "記録なし" : "未確定"))));
    }
    function trends() {
      const rows = history().slice().sort((a, b) => (a.year || 0) - (b.year || 0));
      const max = Math.max(1, ...rows.map(m => number(m[S.metric]) ? m[S.metric] : 0));
      return h("section", {}, h("h2", {}, "同じ大会の年度別推移"), h("ul", { class: "es-year-bars" }, rows.map(m => {
        const known = number(m[S.metric]);
        return h("li", {}, h("div", { class: "es-year-bar" }, h("span", {}, m.year || m.name),
          h("span", { class: "es-track", "aria-hidden": "true" }, h("span", { class: "es-fill", style: "width:" + (known ? m[S.metric] / max * 100 : 0) + "%" })),
          h("b", {}, value(m) + (known ? unit() : ""))), text(fromRecords(m) ? SOURCE_LABEL : m.data_status === "complete" ? "原資料確認済み" : (DATA_STATUS[m.data_status] || "原資料未確認"), fromRecords(m) ? "es-source" : m.data_status === "complete" ? "es-note" : "es-warn-text"), S.metric === "known_fee" && m.unknown_fee_entries > 0 ? text("金額不明 " + int(m.unknown_fee_entries) + "件。既知分だけを表示。", "es-warn-text") : null);
      })), text("人数と参加費は同じ大会・年度の軸で表示します。未確認の年を最高記録と判定しません。"));
    }
    function selectGroup(id, keepTab = false) {
      if (!alive()) return;
      S.group = id || "all";
      if (id && !keepTab) S.tab = "teams";
      render();
      if (S.tab === "teams") box.querySelector("#es-team-title")?.focus();
      else box.querySelector(".es-subnav [aria-current]")?.focus({ preventScroll: true });
    }
    function teamList() {
      return h("section", {}, h("h2", {}, "チーム別の比較"), h("ul", { class: "es-team-list" }, S.data.groups.filter(g => S.group === "all" || g.id === S.group).map(g =>
        h("li", {}, button(h("span", {}, h("b", {}, g.name), h("small", {}, g.comparisons[S.metric] && number(g.comparisons[S.metric].rate) ? rate(g.comparisons[S.metric].rate) + "（増減率）" : "比較保留")), () => selectGroup(g.id), { class: "es-team-link" }), h("strong", {}, value(g.current) + (number(g.current[S.metric]) ? unit() : ""))))), text(S.data.groups.some(g => fromRecords(g.current)) ? SOURCE_LABEL + "は、集計表の所属で分けています（申込団体ではありません）。" : "団体を選ぶと名簿・申込・参加費の内訳を下部で確認できます。"));
    }
    function teams() {
      const data = S.data;
      const groups = data.groups.filter(g => S.group === "all" || g.id === S.group);
      const comp = (g, key, field) => g.comparisons[key] ? g.comparisons[key][field] : null;
      const selected = currentGroup();
      const groupHeading = fromRecords(data.selected) ? "所属" : "申込団体";
      function metricCell(summary) {
        if (!summary) return { value: null, label: "—", note: "" };
        const raw = summary[S.metric];
        const unknown = S.metric === "known_fee" ? summary.unknown_fee_entries : 0;
        if (unknown > 0 && unknown === summary.entries) return { value: null, label: "金額不明", note: "" };
        return { value: number(raw) ? raw : null, label: value(summary), note: unknown > 0 ? "不明 " + int(unknown) + "件" : "" };
      }
      function reportRow(g) {
        const current = metricCell(g.current), previous = metricCell(g.previous);
        const comparison = g.comparisons[S.metric];
        const rate = number(comparison?.rate) ? comparison.rate : null;
        return { id: g.id, name: g.name, current: current.value, previous: previous.value, rate,
          currentLabel: current.label, previousLabel: previous.label, currentNote: current.note, previousNote: previous.note,
          rateLabel: !g.previous ? "比較なし" : previous.value === 0 && number(comparison?.delta) ? "前年0" : "比較保留",
          reason: comparison?.reason || "" };
      }
      const rows = groups.map(reportRow);
      const summary = reportRow(selected || { name: "全体", current: data.selected, previous: data.previous, comparisons: data.comparisons });
      const fallback = h("div", {}, table("団体別前年比", [groupHeading, "今年度", "前年度", "前年比"], rows.map(row =>
        [button(row.name, () => selectGroup(row.id)), row.currentLabel, row.previousLabel, row.rate === null ? row.rateLabel : rate(row.rate)])));
      const details = h("details", { class: "es-team-detail", open: S.teamDetails }, h("summary", {}, "人数・参加費の詳しい内訳"));
      details.addEventListener("toggle", () => {
        if (!box.contains(details)) return;
        S.teamDetails = details.open;
        if (!details.open || details.children.length > 1) return;
        details.append(
        h("div", { class: "es-team-desktop" }, table("団体別の前年との比較", ["申込団体", "実人数", "前年実人数", "人数増減率", "申込件数", "件数増減率", "保存額", "算出額", "既知額", "前年既知額", "参加費増減率", "不明"], groups.map(g => [button(g.name, () => selectGroup(g.id)), value(g.current, "unique_players"), value(g.previous, "unique_players"), rate(comp(g, "unique_players", "rate")), value(g.current, "entries"), rate(comp(g, "entries", "rate")), amount(g.current, "saved_fee"), amount(g.current, "estimated_fee"), amount(g.current, "known_fee"), value(g.previous, "known_fee"), rate(comp(g, "known_fee", "rate")), amount(g.current, "unknown_fee_entries")]))),
        h("div", { class: "es-team-mobile" }, groups.map(g => h("article", {}, h("h3", {}, button(g.name, () => selectGroup(g.id))), h("dl", {}, [
          ["実人数／前年", value(g.current, "unique_players") + "／" + value(g.previous, "unique_players") + "人"], ["人数増減率", rate(comp(g, "unique_players", "rate"))], ["申込件数／前年", fromRecords(g.current) ? "記録なし" : value(g.current, "entries") + "／" + value(g.previous, "entries") + "件"], ["件数増減率", rate(comp(g, "entries", "rate"))], ["延べ出場", int(g.current.person_slots) + "人"], ["保存額", amount(g.current, "saved_fee", "円")], ["算出額", amount(g.current, "estimated_fee", "円")], ["参加費既知額／前年", fromRecords(g.current) ? "記録なし" : int(g.current.known_fee) + "／" + value(g.previous, "known_fee") + "円"], ["参加費増減率", rate(comp(g, "known_fee", "rate"))], ["金額不明", amount(g.current, "unknown_fee_entries", "件")]
        ].map(([label, n]) => [h("dt", {}, label), h("dd", {}, n)]))))));
      });
      const years = [data.selected.year, data.previous?.year].filter(number).map(year => year + "年度").join("／");
      return h("section", { class: "es-team-report" },
        h("h2", { id: "es-team-title", tabindex: "-1" }, "チーム別前年比", h("span", {}, METRICS[S.metric][0])),
        text(fromRecords(data.selected) ? SOURCE_LABEL + "の所属で集計します。申込件数と参加費は記録にありません。" : "申込団体ごとの集計です。前年比は前年度からの増減率です。"),
        withHero(fallback, "mountComparison", { groups: rows, summary, selectedGroup: !!selected,
          unit: unit(), groupHeading, years, onGroup: selectGroup, initialSort: S.teamSort,
          onSort: sort => { S.teamSort = sort; } }),
        details,
        S.group !== "all" ? h("section", {}, h("h3", {}, currentGroup().name + "の年度別推移"), table("団体の参加者数・参加費の年度推移", ["年度", "実人数", "申込件数", "延べ出場", "保存額", "算出額", "金額不明"], history().map(m => [m.year || m.name, value(m, "unique_players"), amount(m, "entries"), int(m.person_slots), amount(m, "saved_fee"), amount(m, "estimated_fee"), amount(m, "unknown_fee_entries")]))) : null);
    }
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
        }, (issues) => issues.length ? table("対象外・要確認の申込", ["申込ID", "団体", "種目", "状態", "確認事項", "修正する選手"], issues.map(i => [i.entrant_id, i.group_name, i.event, status(i.status), checks(i.checks), h("div", { class: "es-issue-actions" }, i.people.map(p => button((p.name || "未登録選手") + "を修正", () => editPerson({ ...p, entrant_id: i.entrant_id }), { class: "es-button" })))])) : text("疑義はありません。")));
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
    function download(tail, label) {
      // 通常のGETと同じ管理者認証・セッションを保つ既存ダウンロード処理を使う。
      const app = typeof A !== "undefined" ? A : root.A; // eslint-disable-line no-undef
      return app.downloadAuthedFile(path(tail), label + ".xlsx");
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
            hits.replaceChildren(...candidates.map(x => h("li", {}, button((x.name || "氏名未登録") + " / " + (x.team || "所属未登録") + " / No." + (x.player_no || "なし"), () => {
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
        h("div", { class: "es-actions" }, button("修正用Excelを取得", () => download("/corrections.xlsx", "申込統計_修正用"), { class: "es-button" }), doc.documentElement.dataset.operatorRole === "owner" ? h("label", { class: "es-file" }, "修正用Excelを読み込む", file) : null)), h("div", { id: "es-correction-preview", role: "region", "aria-label": "修正内容の確認" }));
    }
    // 取り込み・取り消し・対応づけはモーダルで行い、閉じたら数字を読み直す
    function openRecords() { return root.ParticipationUI && root.ParticipationUI.open({ onClose: () => { if (alive()) load(); } }); }
    function sourceNote() {
      const p = S.data.participation || {};
      const notes = [];
      if (p.origin === "participation") notes.push(text(p.virtual ? "この大会はアプリの大会一覧に無いため、" + SOURCE_LABEL + "をそのまま表示しています。" : "この大会は申込システムの確定申込が無いため、対応づけた" + SOURCE_LABEL + "で人数を表示しています。", "es-source"));
      else if (p.ignored) notes.push(text("この大会には確定申込があるため申込だけを数えています。対応づけた参加記録 " + int(p.ignored) + "件は数えていません（二重計上を防ぐため）。"));
      // 申込が0の大会は、参加記録を対応づけていないだけのことがある(大会名からは自動で決めない)
      const unlinked = (p.records || []).filter(r => !r.tournament_id).length;
      if (p.origin === "entries" && !p.linked && unlinked && S.data.selected.entries === 0) notes.push(text("この大会の参加記録を取り込んである場合は、下のボタンから対応づけると人数が出ます（未対応の参加記録 " + int(unlinked) + "大会）。", "es-source"));
      if (doc.documentElement.dataset.operatorRole === "owner") notes.push(h("p", { class: "es-actions" }, button("年度の参加記録（取り込み・対応づけ）", openRecords, { class: "es-button" })));
      return h("div", { class: "es-records" }, notes);
    }
    function annualUnmatched(data) {
      const rows = data.unmatched_entries || [];
      if (!rows.length) return null;
      const content = h("div", {});
      const panel = h("details", { class:"es-annual-unmatched", ontoggle:() => {
        if (!panel.open || content.childNodes.length) return;
        content.append(text("確定申込の未照合枠です。対象を選ぶと大会別の修正画面へ移ります。"),
          table("選手ID未照合の申込枠", ["大会", "申込ID", "種目", "氏名", "かな", "出場所属", "対象"], rows.map(r => [r.tournament_name, r.entrant_id, r.event,
            h("strong", { class:"es-player-name" }, r.name || "氏名未登録"), r.furigana, r.team,
            button("紐づける", () => { S.pendingEdit = { entrant_id:r.entrant_id, slot:r.slot }; S.tid = r.tournament_id; S.mode = "tournament"; load(); }, { class:"es-button", "aria-label":r.name + "・" + r.tournament_name + "の選手IDを紐づける" })])));
      } }, h("summary", {}, "選手ID未照合の一覧（" + int(rows.length) + "枠）"), content);
      return panel;
    }
    function render() {
      clearWidgets();
      const data = S.data;
      const switcher = h("div", { class:"es-mode", role:"group", "aria-label":"統計の範囲" },
        button("大会別", () => { if(S.mode !== "tournament") { S.mode="tournament"; load(); } }, { "aria-pressed":S.mode === "tournament" }),
        button("年度全体", () => { if(S.mode !== "annual") { S.mode="annual"; load(); } }, { "aria-pressed":S.mode === "annual" }));
      if (S.mode === "annual") {
        const total=data.totals;
        box.replaceChildren(...[h("header", {class:"es-heading"}, h("h1", {}, "申込・参加費の統計")), switcher,
          h("label", {class:"es-annual-select"}, "年度", h("select", {"aria-label":"集計する年度", onchange:e=>{ S.annualYear=e.target.value; load(); }}, data.years.map(y=>h("option", {value:y,selected:y===data.year}, y+"年度")))),
          text("4月から翌年3月まで。確定申込を集計し、同じ選手の複数大会出場は年度の実人数で1人として数えます。参加費は入金額ではありません。"),
          h("section", {class:"es-money", "aria-label":"年度の集計"}, [["大会数",total.tournaments,"大会"],["確定申込",total.entries,"件"],["選手実人数",total.unique_players,"人"],["延べ出場",total.person_slots,"人"],["確認できる参加費",total.known_fee,"円"],["金額不明",total.unknown_fee_entries,"件"]].map(([label,n,unit])=>h("p", {},label,h("b", {},number(n)?int(n)+unit:total.participation_tournaments&&label!=="選手実人数"?"記録なし":"未確定")))),
          total.participation_tournaments ? text("実人数と延べ出場には、" + SOURCE_LABEL + "の" + int(total.participation_tournaments) + "大会を含みます。申込件数と参加費は申込システムの大会だけの合計です。", "es-source") : null,
          total.participation_ignored ? text("申込がある大会に対応づけた参加記録 " + int(total.participation_ignored) + "件は、二重に数えないため含めていません。") : null,
          h("p", {class:"es-actions"}, button("年度の参加記録（取り込み・対応づけ）", openRecords, {class:"es-button"})),
          total.unmatched_players ? text("選手ID未照合 " + int(total.unmatched_players) + "枠があるため、年度の実人数は未確定です。", "es-warning") : null,
          annualUnmatched(data),
          data.excluded_tournaments ? text("全道大会 " + int(data.excluded_tournaments) + "件は、この統計に含めていません。", "es-note") : null,
          total.unknown_fee_entries ? text("参加費不明の申込があるため、表示額は確認できる分のみです。", "es-warning") : null,
          total.unverified_tournaments ? text("原資料の全件確認前の大会が " + int(total.unverified_tournaments) + "件あります。", "es-warning") : null,
          h("section", {class:"es-annual-list"}, h("h2", {}, "大会別の内訳"), text("表は横にスクロールできます。"), table("年度内の大会別申込統計", ["開催日", "大会名", "資料", "申込件数", "実人数", "延べ出場", "参加費既知額", "不明"], data.tournaments.map(t=>[t.date, button(t.name,()=>{S.tid=t.tournament_id;S.mode="tournament";load();},{class:"es-button"}), fromRecords(t)?SOURCE_LABEL:DATA_STATUS[t.data_status]||"未確認",amount(t,"entries"),number(t.unique_players)?int(t.unique_players):"未確定",int(t.person_slots),amount(t,"known_fee","円"),amount(t,"unknown_fee_entries")])))].filter(Boolean));
        box.setAttribute("aria-busy", "false"); return;
      }
      const records = fromRecords(data.selected);
      box.replaceChildren(h("header", { class: "es-heading" }, h("h1", {}, "申込・参加費の統計"),
        data.tournament && !records ? h("div", { class:"es-actions" }, button("大会全体のExcel", () => download("/export.xlsx", "申込統計_" + data.tournament.name), { class: "es-button" }), S.group !== "all" ? button("表示中の団体のExcel", () => download("/group/" + encodeURIComponent(S.group) + "/export.xlsx", "申込統計_" + currentGroup().name), { class:"es-button" }) : null) : null), switcher, controls());
      if (!data.tournament || !data.selected) { box.append(text("統計を表示する大会を選んでください。申込がない場合もサンプルデータは表示しません。", "es-empty")); return; }
      box.append(...[sourceNote(), nav(), S.tab === "overview" ? overview() : S.tab === "teams" ? teams() : cumulative(),
        data.comparison_moved ? text("設定済みの前年大会が別の大会系列に移動しました。比較対象と原資料の確認設定で、前年度の比較大会を指定し直してください。", "es-warning") : null,
        !records && data.selected.data_status !== "complete" ? text("原資料の全件確認前です。年度比較・最多記録の判定は保留します。", "es-warning") : null,
        current().entries === 0 ? text("確定申込は0件です。実データだけを表示しています。", "es-empty") : null,
        // 参加記録の大会には申込明細が無いので、明細・修正・比較設定は出さない
        appearances(), ...(records ? [] : [details(), correctionTools(), settings()]), definitions()].filter(node => node !== null));
      box.setAttribute("aria-busy", "false");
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
