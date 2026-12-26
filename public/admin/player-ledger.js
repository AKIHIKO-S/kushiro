"use strict";
// 選手DB 戦績台帳(2026-12-13 改訂見本「戦績台帳A」)+ JTTA Park登録の紐づけ。
// 管理画面の選手タブに差し込む。DOMは h() だけで組む(文字列でHTMLを組まない)。
// JTTA IDは管理画面専用。公開画面・公開APIには一切出さない(サーバー側は別表+許可リスト式)。
// 画面を作り直さずに部分更新する: 名簿の検索・戦績の絞り込みは入力欄を保ったまま一覧だけ差し替える。
(function (root) {
  const TT = root.TT;
  const { h, api, toast } = TT;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const PAGE = 120;   // 名簿は先頭からこの人数ずつ描く(1000人超でも固まらない)
  const RESULT = { w: "勝", l: "敗", wo: "不戦勝", wl: "不戦敗", r: "要確認" };
  const ICONS = {
    search: [["circle", { cx: 10, cy: 10, r: 6.5 }], ["path", { d: "m15 15 6 6" }]],
    edit: [["path", { d: "m4 16 12-12a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L8 20l-5 1zM14 6l4 4" }]],
    printer: [["path", { d: "M6 9V3h12v6M6 18H3V9h18v9h-3M6 14h12v7H6zM17 11.5h1" }]],
    filters: [["path", { d: "M3 7h4m4 0h10M3 17h10m4 0h4" }], ["circle", { cx: 9, cy: 7, r: 2.3 }], ["circle", { cx: 15, cy: 17, r: 2.3 }]],
    sort: [["path", { d: "M7 20V4L3 8M7 4l4 4m6-4v16l-4-4m4 4 4-4" }]],
    back: [["path", { d: "m14 5-7 7 7 7" }]],
    check: [["path", { d: "m4 12 5 5L20 6" }]],
    trend: [["path", { d: "M5 20V9m7 11V4m7 16v-7", "stroke-width": 3 }]],
    list: [["path", { d: "M8 5h13M8 12h13M8 19h13M3 5h.3M3 12h.3M3 19h.3", "stroke-width": 2.4 }]],
    cup: [["path", { d: "M7 3h10v6a5 5 0 0 1-10 0ZM7 5H3v2a5 5 0 0 0 5 5m9-7h4v2a5 5 0 0 1-5 5m-4 2v4m-4 3h8M9 21l1-3h4l1 3" }]],
  };
  function icon(name, size) {
    const s = document.createElementNS(SVG_NS, "svg");
    s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); s.setAttribute("fill", "none");
    s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "1.9");
    s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round");
    s.setAttribute("width", String(size || 18)); s.setAttribute("height", String(size || 18));
    for (const [tag, attrs] of ICONS[name]) {
      const n = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      s.appendChild(n);
    }
    return s;
  }
  // 状態は色だけに頼らない: 確認済=チェック+文字 / 未確認=文字
  const playerNumber = p => p.player_no || "未付与";
  function jttaMark(ok) {
    if (ok == null) return h("span", { className: "jtta" }, "JTTA 取得中");
    return h("span", { className: "jtta" + (ok ? " checked" : "") }, ok ? icon("check") : null, "JTTA" + (ok ? "確認済" : "未確認"));
  }
  const fiscalYear = (d) => {
    const m = String(d || "").match(/^(\d{4})-(\d{2})/);
    if (!m) return 0;
    return +m[2] >= 4 ? +m[1] : +m[1] - 1;
  };
  // サーバーと同じ整形(前後の空白除去・全角数字を半角へ)。確認画面に保存後の姿を出すため。
  const cleanId = (v) => String(v || "").trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  const norm = (s) => (typeof root.normalizePlayerSearch === "function" ? root.normalizePlayerSearch(s) : String(s || "").toLowerCase());
  const nameKey = (s) => String(s || "").normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();
  const kindOf = (event) => (/混合/.test(event) ? 0 : /ダブルス/.test(event) ? 1 : /シングルス/.test(event) ? 2 : 3);
  const slash = (d) => String(d || "").replace(/-/g, "/");

  // ── 戦績の整形(1試合=1行) ──
  function toGame(pid, m, i) {
    const d = root.describePlayerMatch(pid, m);
    const unresolved = !d.won && m.loser_id !== pid && m.loser_partner_id !== pid || !d.walkover && !m.winner_id;
    const date = m.tournament_date || m.played_at || "";
    // ダブルスの連名は分割しない。相手側の照合済みIDを各1回だけ使う。
    const winners = [m.winner_id, m.winner_partner_id], losers = [m.loser_id, m.loser_partner_id];
    const [own, opponents] = d.won ? [winners, losers] : [losers, winners];
    return {
      id: String(m.id || m.match_id || (m.tournament_id + ":" + i)),
      tid: String(m.tournament_id || ""), manual: !!m.is_manual, date, year: fiscalYear(date),
      name: m.tournament_label || "大会名不明", event: m.event || "種目不明", round: m.round || "",
      formerName: d.formerName, opponentFormerNames: d.opponentFormerNames,
      order: i, opponent: d.opponent, club: d.opponentTeam, pair: d.partner || "",
      paired: !!(d.partner || m.winner_partner_id || m.loser_partner_id || m.winner_partner_name || m.loser_partner_name),
      opponentIds: m.status === "completed" && !unresolved && !d.walkover && !opponents.includes(pid)
        ? [...new Set(opponents.filter(id => id && !own.includes(id)))] : [],
      team: (d.won ? m.winner_display_team ?? m.winner_team : m.loser_display_team ?? m.loser_team) || "",
      score: !unresolved && d.score ? d.score.join("–") : "",
      result: unresolved ? "r" : d.walkover ? (d.won ? "wo" : "wl") : (d.won ? "w" : "l"),
    };
  }
  // 確定した勝敗だけを母数にする。不戦と未確定は除く。得点記録が無くても勝敗が確定していれば数える。
  function totals(rows) {
    const t = { wins: 0, losses: 0, walkovers: 0, unresolved: 0, appearances: new Set(rows.filter(g => g.tid && !g.manual && g.result !== "r").map(g => g.tid)).size };
    for (const g of rows) {
      if (g.result === "r") t.unresolved++;
      else if (g.result === "w") t.wins++;
      else if (g.result === "l") t.losses++;
      else t.walkovers++;
    }
    const n = t.wins + t.losses;
    t.games = n;
    t.rate = n ? (100 * t.wins / n).toFixed(1) : "—";
    return t;
  }
  const scoreText = (g) => g.score || (g.result === "r" ? "確認中" : g.result === "wo" || g.result === "wl" ? "対象外" : "記録なし");
  // 大会の最高成績。「決勝」と書かれた試合だけを決勝とみなし、決勝トーナメント・ブロック決勝は含めない。
  // 確定できない(該当する試合が無い)ときは出さない。
  function bestFinish(rows) {
    let best = 0;
    for (const g of rows) {
      if (g.result === "r") continue;
      const r = String(g.round).trim();
      if (r === "決勝") best = Math.max(best, g.result === "w" || g.result === "wo" ? 4 : 3);
      else if (r === "準決勝") best = Math.max(best, 2);
      else if (r === "準々決勝") best = Math.max(best, 1);
    }
    return ["", "ベスト8", "ベスト4", "準優勝", "優勝"][best];
  }
  function groupBy(rows, key) {
    const out = new Map();
    for (const r of rows) { const k = key(r); if (!out.has(k)) out.set(k, []); out.get(k).push(r); }
    return out;
  }
  const STATS_RANK_BRACKET = /第?(?:\d+位[・、,/~〜–-]?|\d+[・、,/~〜–-])*\d+位(?:別)?(?:決勝)?トーナメント/gu;
  const STATS_PHASE = /第?(?:\d+(?:回戦)?[~〜–-])?\d+回戦|[A-Z]+ブロック|(?:予選|決勝)?リーグ(?:戦)?|(?:予選|決勝)?トーナメント|代表決定戦(?:第?\d+組|\((?:[上下]段|[右左][上下])\))?|総合(?:戦|決勝)|準々決勝|準決勝|決勝|予選|本戦|個人戦/gu;
  function statsEvent({ event, paired }, playerGender) {
    const label = event.normalize("NFKC").replace(/\s+/gu, "");
    const withoutRankBracket = label.replace(STATS_RANK_BRACKET, "");
    const withoutPhase = withoutRankBracket.replace(STATS_PHASE, "");
    const base = withoutPhase.replace(/[()・]/gu, "");
    // 進行上の表記だけを外す。年代・学年・部別などが残る種目は独立させる。
    const regular = base.match(/^(?:一般(?:の部)?)?(男子|女子|(?:男女)?混合|ミックス)?(シングルス?|ダブルス?|単|複)?(?:一般(?:の部)?)?$/u);
    if (!regular) return event;
    const [, division, type] = regular;
    if (!type && withoutRankBracket === label && (!division || withoutPhase === label)) return event;
    const mixed = /混合|ミックス/u.test(division || "");
    const doubles = type ? /ダブル|複/u.test(type) : paired || mixed;
    if (mixed) return doubles ? "混合ダブルス" : event;
    const gender = division || (!doubles && (playerGender === "male" ? "男子" : playerGender === "female" ? "女子" : ""));
    return (gender || "") + (doubles ? "ダブルス" : "シングルス");
  }
  function statsByEvent(rows, gender) {
    return [...groupBy(rows, g => statsEvent(g, gender))]
      .sort(([a], [b]) => kindOf(a) - kindOf(b) || a.localeCompare(b, "ja"))
      .map(([event, games]) => ({ event, ...totals(games) }));
  }
  const byDateDesc = (a, b) => String(b[0].date).localeCompare(String(a[0].date)) || String(a[0].tid).localeCompare(String(b[0].tid));
  const splitPair = (text) => String(text || "").split("・").map(x => h("span", {}, x));
  const joinNames = (nodes) => nodes.flatMap((n, i) => (i ? ["・", n] : [n]));

  const ja = new Intl.Collator("ja");
  const reading = p => norm(p.furigana || p.name);
  // 対戦回数の多い相手と、その相手への勝敗を個人スタッツから取り出す。
  function topOpponents(rows, players) {
    const byId = new Map();
    for (const g of rows) {
      for (const id of g.opponentIds) {
        const player = players.get(id);
        if (!player) continue;
        if (!byId.has(id)) byId.set(id, { player, meetings: [], latest: "" });
        const entry = byId.get(id);
        entry.meetings.push(g);
        if (g.date > entry.latest) entry.latest = g.date;
      }
    }
    const sorted = [...byId.values()].sort((a, b) =>
      b.meetings.length - a.meetings.length || b.latest.localeCompare(a.latest) ||
      ja.compare(reading(a.player), reading(b.player)) || a.player.id.localeCompare(b.player.id));
    let rank = 0;
    return sorted.slice(0, 5).map(({ player, meetings }, i) => {
      if (!i || meetings.length !== sorted[i - 1].meetings.length) rank = i + 1;
      return { player, meetings, rank, ...totals(meetings) };
    });
  }
  const branchOf = p => TT.officialBranch(p.branch || p.team) || "支部なし";
  const displayedTeam = p => p.display_team || p.team;
  // 支部色は登録済みの支部に限る。大会当時の所属名から支部を推測すると、同じ選手でも色が変わる。
  function withBranchColor(element, raw) {
    const branch = TT.officialBranch(raw);
    if (branch) element.style.setProperty("--player-branch", TT.branchColor(branch).fg);
    else element.style.removeProperty("--player-branch");
    return element;
  }
  const genderOf = p => p.gender === "male" ? "男子" : p.gender === "female" ? "女子" : "未設定";
  const byBranch = (a, b) => (a === "支部なし") - (b === "支部なし") || ja.compare(a, b);
  // 一覧をふりがな順にしてから渡す。出場数・レートが同じときもその順序を保つ。
  function rosterGroups(list, view, kanaRow) {
    if (view === "flat") return [["", list]];
    if (view === "rating") return [["", [...list].sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0))]];
    const key = {
      accordion: p => kanaRow(reading(p)), branch: branchOf, gender: genderOf,
      team: p => displayedTeam(p) || "無所属", category: p => TT.catLabel(p.category || "general"),
    }[view];
    const groups = [...groupBy(list, key)];
    const order = {
      accordion: ["あ行","か行","さ行","た行","な行","は行","ま行","や行","ら行","わ行","他"],
      gender: ["男子","女子","未設定"], category: [...TT.CATS.map(c => c.l), "シニア"],
    }[view];
    const rank = label => order.includes(label) ? order.indexOf(label) : order.length;
    groups.sort(([a], [b]) => order ? rank(a) - rank(b) : view === "branch" ? byBranch(a, b)
      : (a === "無所属") - (b === "無所属") || ja.compare(a, b));
    if (view !== "accordion") {
      for (const [, people] of groups) people.sort((a, b) => (b.appearances || 0) - (a.appearances || 0));
    }
    return groups;
  }

  function mount(host, A) {
    const mobile = root.matchMedia ? root.matchMedia("(max-width: 790px)") : { matches: false, addEventListener() {} };
    // 申込集計ではレート順を出さない。従来一覧を伴わない単独表示は平らな名簿を使う。
    const sortOptions = [...document.querySelectorAll("#pView option")];
    if (!sortOptions.length) sortOptions.push({ value: "flat", textContent: "フラット一覧" });
    const st = {
      q: "", jtta: "all", view: sortOptions[0].value, sel: "", tab: "matches", year: null, mq: "", event: "", outcome: "", filters: false,
      pane: "list", summary: null, summaryError: false,
      cache: new Map(),   // playerId -> { full, games, jtta, affiliations }
      status: new Map(),  // playerId -> loading | error
      listY: 0,
    };
    const dialog = h("dialog", { className: "pl-dlg", "aria-labelledby": "plDlgTitle" });
    const dlgTitle = h("h2", { id: "plDlgTitle" });
    const dlgBody = h("div", { className: "pl-dbody" });
    dialog.append(h("div", { className: "dialog-head" }, dlgTitle, h("button", { type: "button", "data-close": "" }, "閉じる")), dlgBody);
    dialog.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) dialog.close(); });
    const paperOnly = h("div", { className: "pl pl-paperonly", "aria-hidden": "true" });
    dialog.addEventListener("close", () => paperOnly.replaceChildren());
    const pinned = h("div", { className: "pl-pinned", hidden: "" });
    const rosterForm = h("div", { className: "pl-rosterform" });
    const hits = h("span", { className: "pl-hits", role: "status" });
    const rosterEl = h("div", { className: "pl-roster" });
    // 狭い画面では名簿を探す間だけ整備用の操作を畳む。従来の一覧への切替は残す。
    const mobileTools = h("details", { className: "pl-mobile-tools" }, h("summary", {}, "追加・管理"));
    const listEl = h("aside", { className: "pl-list", "aria-label": "選手一覧" },
      h("div", { className: "rail-head" }, h("h2", {}, "選手一覧"), hits, h("button",{type:"button",className:"pl-team-mobile",onClick:()=>A.setPlayerMode("teams")},"チームDB"), mobileTools), rosterForm, rosterEl);
    const detailEl = h("article", { className: "pl-detail", "aria-label": "選手情報" });
    const mainEl = h("div", { className: "pl-main", "data-pane": "list" }, listEl, detailEl);
    const toolbar = h("div", { className: "pl-toolbar" });
    const pageEl = h("div", { className: "pl" }, toolbar, pinned, mainEl, dialog);
    host.replaceChildren(pageEl);
    document.querySelectorAll(".pl-paperonly").forEach(n => n.remove());
    document.body.appendChild(paperOnly);

    let roster = [], rosterById = new Map();
    const dup = new Map();
    function indexRoster() {
      roster = (A.state.players || []).filter(p => !p.merged_into)
        .sort((a, b) => ja.compare(reading(a), reading(b)));
      rosterById = new Map(roster.map(p => [p.id, p]));
      const selected = branchSel.value;
      const branches = [...new Set(roster.map(branchOf))].sort(byBranch);
      branchSel.replaceChildren(h("option", { value: "" }, "全支部"),
        ...branches.map(label => h("option", { value: label, selected: label === selected ? "" : null }, label)));
      dup.clear();
      for (const p of roster) { const k = nameKey(p.name); dup.set(k, (dup.get(k) || 0) + 1); }
    }
    const isOk = (id) => st.summary?.has(id);
    const cur = () => st.cache.get(st.sel);
    const games = () => (cur() ? cur().games : []);
    const years = () => [...new Set(games().map(g => g.year).filter(Boolean))].sort((a, b) => b - a);
    const periodGames = () => games().filter(g => !st.year || String(g.year) === st.year);
    const periodName = () => root.recordNameForPeriod(cur().full.name, periodGames().map(g => g.formerName));
    const nameCaption = (p, name) => {
      if (name === p.name) return p.furigana || "";
      return name.split("／").includes(p.name) ? "" : "現在の氏名　" + p.name;
    };
    const periodLabel = () => (st.year ? st.year + "年度" : "通算");
    function matching() {
      const q = norm(st.mq);
      return periodGames().filter(g => (!st.event || st.event === g.event) && (!st.outcome || st.outcome === g.result) &&
        (!q || [g.name, g.event, g.round, g.opponent, g.club, g.pair, g.formerName].some(x => norm(x).includes(q))));
    }

    function modal(title, body, cls) {
      dialog.className = "pl-dlg" + (cls ? " " + cls : "");
      dlgTitle.textContent = title;
      dlgBody.replaceChildren(body);
      if (!dialog.open) dialog.showModal();
      dialog.scrollTop = 0;
    }

    let summaryRequest = 0;
    async function loadSummary() {
      const request = ++summaryRequest;
      let result;
      try { result = await api.get("/api/players/jtta-summary"); } catch (_) { /* 再試行を表示する */ }
      if (request !== summaryRequest) return;
      st.summary = Array.isArray(result?.verified) ? new Set(result.verified) : null;
      st.summaryError = !st.summary;
      jSel.disabled = !st.summary;
      if (st.summaryError) st.jtta = jSel.value = "all";
      summaryRetry.hidden = !st.summaryError;
    }
    // 選手を選んだときだけ戦績を一度取得。別の選手へ戻った際も旧い応答を適用しない。
    let detailRequest = 0;
    async function loadDetail(id, force) {
      const request = ++detailRequest;
      if (!force && st.cache.has(id)) return;
      st.cache.delete(id);
      st.status.set(id, "loading");
      try {
        const [rec, member] = await Promise.all([
          api.get("/api/players/" + id + "/match-records?view=ledger"),
          api.get("/api/players/" + id + "/jtta"),
        ]);
        if (request !== detailRequest) return;
        if (rec?.player?.id !== id || !Array.isArray(rec.matches) || !Array.isArray(rec.affiliations) ||
            !member || !("jtta" in member)) throw new Error("選手を読み込めませんでした");
        st.cache.set(id, { full: rec.player, games: rec.matches.map((m, i) => toGame(id, m, i)),
          jtta: member.jtta, affiliations: rec.affiliations, tournamentAffiliations: rec.tournament_affiliations || [] });
        if (st.cache.size > 8) st.cache.delete(st.cache.keys().next().value);
        st.status.delete(id);
      } catch (_) { if (request === detailRequest) st.status.set(id, "error"); }
    }

    // ── 名簿 ──
    function filtered() {
      const raw = st.q.trim(), q = norm(st.q), ql = nameKey(st.q);
      let list = roster;
      if (q) list = list.filter(p => String(p.id) === raw || String(p.player_no || "") === raw ||
        [p.name, p.furigana, p.team, p.display_team, p.branch, p.name_aliases].some(v => norm(v).includes(q) || nameKey(v).includes(ql)));
      if (st.jtta === "ok") list = list.filter(p => isOk(p.id));
      if (st.jtta === "none") list = list.filter(p => !isOk(p.id));
      if (genderSel.value) list = list.filter(p => genderOf(p) === genderSel.value);
      if (branchSel.value) list = list.filter(p => branchOf(p) === branchSel.value);
      if (noId.checked) list = list.filter(p => !p.player_no);
      return list;
    }
    function personRow(p) {
      const same = dup.get(nameKey(p.name)) || 0;
      return withBranchColor(h("button", { type: "button", className: "person", "data-person": p.id, "aria-current": p.id === st.sel ? "true" : null },
        h("span", { className: "person-name" }, p.name, same > 1 ? h("small", {}, " 同姓同名 " + same + "名") : null),
        h("span", { className: "person-team" }, displayedTeam(p) || "所属未登録",
          p.branch ? h("span", { className: "person-branch" }, TT.normalizeBranch(p.branch)) : null),
        h("span", { className: "person-meta" }, "ID " + playerNumber(p), st.summaryError ? null : jttaMark(isOk(p.id))),
        h("span", { className: "attends" }, st.view === "rating" ? "レート " + (p.rating ?? "未算出") : (p.appearances || 0) + "大会"),
        h("span", { className: "pointer", "aria-hidden": "true" })), p.branch);
    }
    // 閉じたグループは見出しだけを作る。検索・並び替えを変えるまで展開数を保つ。
    const expanded = new Map();
    // 選手一覧を作る。検索語と性別・支部などの絞り込みを反映し、対象の選手を個人明細で開く。
    function renderRoster() {
      const list = filtered();
      hits.textContent = list.length + " 名";
      const count = [genderSel.value, branchSel.value, noId.checked, st.jtta !== "all"].filter(Boolean).length;
      filterLabel.textContent = count ? "絞り込み " + count : "絞り込み";
      filterButton.classList.toggle("applied", count > 0);
      const groups = rosterGroups(list, st.view, A._kanaRow);
      let remaining = PAGE;
      const nodes = groups.map(([label, people], i) => {
        const body = h("div", {});
        const initial = expanded.get(label) ?? (!i || (st.q.trim() && remaining > 0) ? Math.min(remaining, PAGE) : 0);
        function fill(size) {
          expanded.set(label, size);
          const more = size < people.length ? h("button", { type: "button", className: "more-rows", onClick: () => {
            fill(size + PAGE);
            body.children[size]?.focus({ preventScroll: true });
          } }, "さらに表示（残り" + (people.length - size) + "名）") : "";
          body.replaceChildren(...people.slice(0, size).map(personRow), more);
        }
        if (initial) { fill(initial); remaining = Math.max(0, remaining - Math.min(initial, people.length)); }
        if (!label || (st.view === "accordion" && st.q.trim() && groups.length === 1)) return body;
        const heading = h("span", {}, label);
        if (st.view === "branch") withBranchColor(heading, label);
        const group = h("details", { className: "pl-group", open: initial ? "" : null },
          h("summary", {}, heading, h("small", {}, people.length + "名")), body);
        group.addEventListener("toggle", () => {
          if (!group.isConnected) return;
          if (!group.open) { expanded.set(label, 0); body.replaceChildren(); }
          else if (!body.childElementCount) fill(PAGE);
        });
        return group;
      });
      rosterEl.replaceChildren(...nodes,
        !list.length ? h("div", { className: "empty" }, "該当する選手がいません。", h("button", { type: "button", "data-clear-list": "" }, "検索を解除")) : "");
    }
    function changeRoster() {
      st.q = rosterInput.value;
      st.view = sortSel.value;
      st.jtta = jSel.value;
      expanded.clear();
      rosterEl.scrollTop = 0;
      renderRoster();
    }
    const rosterInput = h("input", { type: "search", autocomplete: "off", id: "plRosterText", "aria-label": "氏名・ふりがな・所属・ID", placeholder: "氏名・ふりがな・所属・ID" });
    rosterInput.addEventListener("input", changeRoster);
    const sortSel = h("select", { "aria-label": "選手の並べ方", onChange: changeRoster },
      sortOptions.map(o => h("option", { value: o.value }, o.textContent)));
    const genderSel = h("select", { "aria-label": "性別で絞り込む", onChange: changeRoster },
      h("option", { value: "" }, "全性別"), ["男子", "女子", "未設定"].map(v => h("option", { value: v }, v)));
    const branchSel = h("select", { "aria-label": "支部で絞り込む", onChange: changeRoster });
    const noId = h("input", { type: "checkbox", onChange: changeRoster });
    const jSel = h("select", { "aria-label": "JTTA Park登録で絞り込む" },
      [["all", "JTTA: すべて"], ["ok", "JTTA: 確認済のみ"], ["none", "JTTA: 未確認のみ"]].map(([v, l]) => h("option", { value: v }, l)));
    jSel.addEventListener("change", changeRoster);
    jSel.disabled = true;
    const summaryRetry = h("button", { type: "button", hidden: "", onClick: async () => {
      await loadSummary(); renderRoster();
    } }, "JTTA情報を再取得");
    function clearFilters() {
      genderSel.value = branchSel.value = "";
      noId.checked = false;
      jSel.value = "all";
      changeRoster();
    }
    const filterPanel = h("div", { className: "pl-jfilter", id: "plFilters", hidden: "" },
      [branchSel, genderSel, jSel].map(field => h("label", { className: "pl-choice" }, field)),
      h("label", { className: "pl-noid" }, noId, "ID未付与のみ"),
      h("button", { type: "button", onClick: clearFilters }, "絞り込み解除"));
    const filterLabel = h("span", {}, "絞り込み");
    const filterButton = h("button", { type: "button", "aria-controls": "plFilters", "aria-expanded": "false",
      onClick: () => {
        filterPanel.hidden = !filterPanel.hidden;
        filterButton.setAttribute("aria-expanded", String(!filterPanel.hidden));
      } }, icon("filters", 16), filterLabel);
    rosterForm.append(summaryRetry, h("label", { className: "search" }, icon("search"), rosterInput),
      h("div", { className: "pl-sort" }, h("label", { className: "pl-choice" }, icon("sort", 16), sortSel), filterButton), filterPanel);

    // ── 選択 ──
    const dirty = () => { const f = pageEl.querySelector(".pl-editform"); return !!(f && f.__changed && f.__changed()); };
    function guard(action) {
      if (!dirty()) { action(); return; }
      modal("入力中の変更があります", h("div", {}, h("p", {}, "変更を保存せずに移動しますか？"),
        h("div", { className: "form-actions" },
          h("button", { type: "button", "data-close": "" }, "編集に戻る"),
          h("button", { type: "button", onClick: () => { dialog.close(); action(); } }, "保存せず移動"))));
    }

    // 同じ #players の中だけで「一覧・個人戦績・スタッツ等」を行き来する。
    // iPhoneの戻る操作に備え、通信を待たずタップ時に履歴を積む。氏名・ID・検索語は残さない。
    let visit = null, reopenSheet = null, resumeEdit = false;
    function ledgerState() {
      const nav = root.history.state?.playerLedger;
      return visit && nav?.visit === visit ? nav : null;
    }
    function remember(tab, replace = false, sheet = false) {
      const state = { ...root.history.state, playerLedger: { visit, tab, sheet } };
      if (replace) root.history.replaceState(state, "");
      else root.history.pushState(state, "");
    }
    function enterDetail(id) {
      st.listY = root.scrollY;
      if (mobile.matches) {
        visit = Date.now();
        st.tab = "matches";
        remember("list", true);
        remember("matches");
      }
      select(id);
    }
    function switchTab(tab) {
      const here = ledgerState();
      if (here && here.tab !== tab && here.tab !== "list") {
        if (tab === "matches") root.history.back();
        else remember(tab, here.tab !== "matches");
      }
      st.tab = tab;
      renderDetail();
    }
    function showList() {
      st.pane = mainEl.dataset.pane = "list";
      if (st.tab === "edit") { st.tab = "matches"; renderDetail(); }
      observeHeader();
      const c = rosterEl.querySelector("[aria-current]") || rosterInput;
      c.focus({ preventScroll: true });
      root.requestAnimationFrame(() => {
        if (st.pane === "list" && listEl.getClientRects().length) root.scrollTo(0, st.listY);
      });
    }
    function backToList() {
      const here = ledgerState();
      showList();
      if (here && here.tab !== "list") root.history.go(here.tab === "matches" ? -1 : -2);
    }
    function openSheet(open) {
      open();
      const here = ledgerState();
      if (here && dialog.open && !here.sheet) {
        reopenSheet = open;
        remember(here.tab, false, true);
      }
    }
    dialog.addEventListener("close", () => {
      if (!dialog.open && ledgerState()?.sheet) root.history.back();
    });
    root.addEventListener("popstate", () => {
      const next = ledgerState();
      if (!next || !st.sel || !pageEl.isConnected || host.hidden || A.activeTab !== "players") return;
      if (next.sheet) { reopenSheet?.(); return; }
      if (resumeEdit) {
        resumeEdit = false;
        guard(() => switchTab("matches"));
        return;
      }
      // 編集の確認ダイアログと未保存の入力は、戻るだけで破棄させない。
      if (dirty() && next.tab !== "edit") {
        resumeEdit = !dialog.open;
        if (dialog.open) dialog.close();
        root.history.forward();
        return;
      }
      if (dialog.open) dialog.close();
      if (next.tab === "list") { showList(); return; }
      if (st.pane === "list") { select(st.sel); return; }
      if (next.tab !== st.tab) { st.tab = next.tab; renderDetail(); }
    });

    // 画面左端はブラウザが担当する。内側からの右スワイプも同じ履歴を1段だけ戻す。
    let swipe = null;
    pageEl.addEventListener("touchstart", e => {
      const t = e.touches[0];
      swipe = mobile.matches && st.pane === "detail" && e.touches.length === 1 &&
        t.clientX > 32 && t.clientX < root.innerWidth * 0.6 &&
        !e.target.closest("input,select,textarea,[contenteditable],.report-layout") &&
        root.visualViewport?.scale === 1 && ledgerState()
        ? { x: t.clientX, y: t.clientY, scroll: root.scrollY } : null;
    }, { passive: true });
    pageEl.addEventListener("touchcancel", () => { swipe = null; });
    pageEl.addEventListener("touchend", e => {
      const start = swipe, t = e.changedTouches[0];
      swipe = null;
      if (!start || !t || e.touches.length || st.pane !== "detail" || Math.abs(root.scrollY - start.scroll) > 8) return;
      const dx = t.clientX - start.x, dy = Math.abs(t.clientY - start.y);
      if (dx >= Math.max(72, root.innerWidth * .2) && dy < dx / 3) root.history.back();
    }, { passive: true });

    async function select(id, o) {
      mobileTools.open = false;
      const switched = id !== st.sel;
      st.sel = id; st.pane = "detail"; st.status.delete(id);
      if (switched || st.tab === "edit") {
        if (st.tab === "edit") st.tab = "matches";
        Object.assign(st, { mq: "", event: "", outcome: "", filters: false, year: null });
      }
      mainEl.dataset.pane = "detail";
      markCurrent(id);
      renderDetail();
      root.scrollTo(0, 0);
      if (o && o.keyboard) { const b = rosterEl.querySelector("[data-person='" + id + "']"); if (b) b.focus({ preventScroll: true }); }
      await loadDetail(id);
      if (st.sel !== id || st.pane !== "detail") return;   // 別の選手へ切り替わった後に戻ってきた応答は捨てる
      renderDetail();
      if (mobile.matches) { const t = detailEl.querySelector("h1"); if (t) t.focus({ preventScroll: true }); }
    }
    function markCurrent(id) {
      const old = rosterEl.querySelector("[aria-current]"); if (old) old.removeAttribute("aria-current");
      const b = rosterEl.querySelector("[data-person='" + id + "']"); if (b) b.setAttribute("aria-current", "true");
    }

    // ── 詳細 ──
    function hero(rec) {
      const p = rec.full, t = totals(periodGames());
      const name = st.tab === "edit" ? p.name : periodName();
      withBranchColor(pinned, p.branch);
      pinned.replaceChildren(h("strong", { "aria-hidden": "true" }, name || ""),
        h("span", { "aria-hidden": "true" }, t.wins + "勝 " + t.losses + "敗"));
      const site = TT.associationLink();
      if (site) pinned.append(site);
      return withBranchColor(h("section", { className: "identity" },
        h("div", { className: "profile" },
          h("div", { className: "meta-line" },
            root.EntryDesk?.fromDesk?.() ? h("a",{className:"kh-return",href:root.EntryDesk.fromDesk().hash},"申込へ戻る") : null,
            h("button", { type: "button", className: "pl-golist" }, icon("back"), "選手一覧"), TT.associationLink(),
            h("span", {}, "選手ID ", h("b", {}, playerNumber(p))), jttaMark(!!(rec.jtta && rec.jtta.verified))),
          h("div", { className: "name" }, h("h1", { tabindex: "-1" }, name || ""), h("span", {}, nameCaption(p, name))),
          h("div", { className: "team" }, h("strong", {}, displayedTeam(p) || "所属未登録"),
            p.display_team ? h("span", {}, slash(p.latest_tournament_team_date) + " 大会時") : null,
            p.branch ? h("span", { className: "person-branch" }, TT.normalizeBranch(p.branch)) : null,
            p.category ? h("span", {}, ({ general: "一般", elementary: "小学生", junior: "中学生", high: "高校生", student: "学生" })[p.category] || p.category) : null,
            h("span", {}, t.appearances + "大会出場"))),
        h("div", { className: "season" },
          h("div", { className: "won" }, h("span", {}, periodLabel()),
            h("strong", {}, h("b", {}, t.wins), "勝 ", h("b", {}, t.losses), "敗")),
          h("div", { className: "rate" },
            h("div", {}, "勝率 ", h("b", {}, t.games ? t.rate + "%" : "—"), h("small", {}, "(" + t.games + "試合中)")),
            h("div", { className: "track", "aria-hidden": "true" }, h("i", { style: { width: (t.games ? t.rate : 0) + "%" } })),
            h("small", {}, "不戦 " + t.walkovers + "件・要確認 " + t.unresolved + "件を除く")))), p.branch);
    }
    function menu() {
      const tab = (key, label, ic) => h("button", { type: "button", "data-tab": key, "aria-current": st.tab === key ? "true" : null }, icon(ic), label);
      return h("nav", { className: "actions", "aria-label": "選手メニュー" },
        tab("matches", "戦績", "list"), tab("overview", "スタッツ", "trend"), tab("edit", "編集", "edit"),
        h("button", { type: "button", className: "pl-toprint", "aria-label": "印刷・PDF" }, icon("printer"), "印刷", h("span", {}, "・PDF")));
    }
    function tools() {
      const all = years();
      const shown = all.slice(0, mobile.matches ? 2 : 3);
      if (st.year && !shown.includes(+st.year) && all.includes(+st.year)) shown[shown.length - 1] = +st.year;
      shown.sort((a, b) => b - a);
      const older = all.filter(y => !shown.includes(y));
      const n = Number(!!st.event) + Number(!!st.outcome);
      const open = st.filters || !!st.mq || !!n;
      const events = [...new Set(periodGames().map(g => g.event))].sort((a, b) => kindOf(a) - kindOf(b) || a.localeCompare(b, "ja"));
      const yb = (y, label) => h("button", { type: "button", "data-year": y, "aria-current": String(st.year) === String(y) ? "true" : null },
        label, y ? h("span", { className: "suffix" }, "年度") : null);
      const ftext = h("input", { type: "search", autocomplete: "off", className: "pl-ftext", "aria-label": "大会・相手・所属・ペア", placeholder: "大会・相手・所属・ペア", value: st.mq });
      ftext.addEventListener("input", () => { st.mq = ftext.value; refreshRecords(); });
      const kind = h("select", { "aria-label": "種目" }, h("option", { value: "" }, "全種目"), events.map(x => h("option", { value: x, selected: st.event === x ? "" : null }, x)));
      kind.addEventListener("change", () => { st.event = kind.value; refreshRecords(); refreshFilterButtons(); });
      const res = h("select", { "aria-label": "勝敗" }, h("option", { value: "" }, "すべて"),
        Object.entries(RESULT).map(([k, l]) => h("option", { value: k, selected: st.outcome === k ? "" : null }, l)));
      res.addEventListener("change", () => { st.outcome = res.value; refreshRecords(); refreshFilterButtons(); });
      return h("div", { className: "tools" },
        h("div", { className: "years", role: "group", "aria-label": "集計年度" },
          shown.map(y => yb(y, String(y))), yb("", "通算"),
          older.length ? h("select", { className: "pl-older", "aria-label": "以前の年度", onChange: (e) => { if (e.target.value) setYear(e.target.value); } },
            h("option", { value: "" }, "以前"), older.map(y => h("option", { value: y }, y + "年度"))) : null,
          st.tab === "matches" ? h("button", { type: "button", className: "pl-mfilter", "aria-label": "戦績の検索と絞り込み", "aria-expanded": String(open) }, icon("search"), "検索" + (n ? " " + n : "")) : null),
        st.tab === "matches" ? h("div", { className: "pl-mtools" + (open ? " expanded" : "") },
          h("div", { className: "finder" }, h("label", { className: "search" }, icon("search"), ftext),
            h("button", { type: "button", className: "pl-more", "aria-expanded": String(st.filters) }, icon("filters"), "絞り込み" + (n ? " " + n : ""))),
          h("div", { className: "pl-refine", hidden: st.filters ? null : "" },
            h("label", {}, "種目", kind), h("label", {}, "勝敗", res),
            h("button", { type: "button", "data-reset": "" }, "条件を解除"))) : null);
    }
    function refreshFilterButtons() {
      const n = Number(!!st.event) + Number(!!st.outcome);
      const m = detailEl.querySelector(".pl-mfilter"), mo = detailEl.querySelector(".pl-more");
      if (m) m.replaceChildren(icon("search"), "検索" + (n ? " " + n : ""));
      if (mo) mo.replaceChildren(icon("filters"), "絞り込み" + (n ? " " + n : ""));
    }
    function ledgerBlock(rows, all, open) {
      const g0 = rows[0];
      const finish = bestFinish(all);
      const player = g => g.formerName || cur().full.name || "";
      const row = (g) => h("button", { type: "button", className: "match", "data-match": g.id, "data-result": g.result },
        h("span", { className: "ledger-outcome" }, RESULT[g.result]),
        h("span", { className: g.score ? "ledger-score" : "ledger-missing" }, scoreText(g)),
        h("span", { className: "ledger-home" }, joinNames(splitPair(g.pair ? player(g) + "・" + g.pair : player(g)))),
        h("span", { className: "ledger-vs" }, "vs"),
        h("strong", { className: "ledger-away" }, joinNames(splitPair(g.opponent))),
        h("span", { className: "ledger-club", title: g.club }, g.club),
        h("span", { className: "ledger-round" }, g.round),
        h("span", { className: "ledger-sr" }, "試合の詳細"));
      const events = [...groupBy(rows, g => g.event).entries()].sort((a, b) => kindOf(a[0]) - kindOf(b[0]) || a[0].localeCompare(b[0], "ja"));
      return h("details", { className: "tournament", "data-tournament": g0.tid, open: open ? "" : null },
        h("summary", {}, h("time", { datetime: g0.date }, slash(g0.date)), h("b", { className: "ledger-title" }, g0.name),
          finish ? h("span", { className: "ledger-finish", title: "大会の最高成績" }, icon("cup", 16), h("span", { className: "ledger-sr" }, "大会の最高成績"), finish) : null,
          h("span", { className: "ledger-count" }, rows.length + "試合")),
        events.map(([name, rs]) => h("section", { className: "ledger-event" }, h("h3", {}, name),
          rs.slice().sort((a, b) => a.order - b.order).map(row))));
    }
    function recordsNode() {
      const filtered = matching();
      const all = groupBy(periodGames(), g => g.tid);
      const limited = st.mq.trim() || st.outcome || st.event;
      const groups = [...groupBy(filtered, g => g.tid).values()].sort(byDateDesc);
      const note = limited && filtered.length
        ? h("div", { className: "limit" }, "該当 " + filtered.length + "試合" + (st.event || st.outcome ? "　" + [st.event, RESULT[st.outcome]].filter(Boolean).join("・") : ""),
          h("button", { type: "button", "data-reset": "" }, "条件を解除")) : null;
      if (!groups.length) {
        return h("div", {}, h("div", { className: "empty" }, h("h2", {}, limited ? "条件に合う試合がありません" : "この期間の試合記録はありません"),
          limited || st.year ? h("button", { type: "button", "data-reset": "" }, "条件を解除") : null));
      }
      return h("div", {}, note, groups.map((rows, i) => ledgerBlock(rows, all.get(rows[0].tid), i === 0 || !!limited)));
    }
    // 過去結果や選手情報を更新した後、開いている個人明細の戦績・所属表示を読み直す。
    function refreshRecords() {
      const box = detailEl.querySelector(".pl-records");
      if (box) box.replaceChildren(recordsNode());
    }
    function setYear(y) {
      st.year = String(y || "");
      if (st.event && !periodGames().some(g => g.event === st.event)) st.event = "";
      if (st.tab === "edit") st.tab = "matches";
      renderDetail();
      const b = detailEl.querySelector("[data-year='" + st.year + "']"); if (b) b.focus({ preventScroll: true });
    }

    // ── スタッツ ──
    function record(t) {
      return h("span", { className: "stats-record" }, h("span", { className: "stats-win" }, h("b", {}, t.wins), "勝"), h("span", { className: "stats-loss" }, h("b", {}, t.losses), "敗"));
    }
    function opponentName(t) {
      return root.recordNameForPeriod(t.player.name, t.meetings.map(g => g.opponentFormerNames[t.player.id]));
    }
    function showMeetings(t) {
      const opponent = opponentName(t);
      const games = t.meetings.slice().sort((a, b) => b.date.localeCompare(a.date) || a.order - b.order);
      modal("対戦履歴", h("div", { className: "game stats-meetings" },
        h("h3", {}, periodName(), " 対 ", opponent),
        h("p", {}, periodLabel(), "　", t.games + "回　", record(t), "　勝率 " + t.rate + "%"),
        h("dl", {}, games.map(g => h("div", {},
          h("dt", {}, [slash(g.date), g.name].filter(Boolean).join("　")),
          h("dd", {}, h("strong", { className: g.result === "w" ? "stats-win" : "stats-loss" }, RESULT[g.result]),
            "　", scoreText(g), h("small", {}, [g.event, g.round].filter(Boolean).join("　")),
            g.pair ? h("small", {}, "ペア　", g.pair) : null,
            g.opponent !== opponent ? h("small", {}, "相手　", g.opponent) : null))))));
    }
    function opponentRanking(rows) {
      const top = topOpponents(rows, rosterById);
      const row = t => {
        const p = t.player;
        const sameName = dup.get(nameKey(p.name)) > 1 && p.player_no;
        return h("tr", {},
          h("td", { className: "stats-rank" }, h("b", {}, t.rank)),
          h("th", { scope: "row" }, h("button", { type: "button", "aria-haspopup": "dialog",
            onClick: () => openSheet(() => showMeetings(t)) },
            withBranchColor(h("span", {}, opponentName(t)), p.branch), p.team || p.branch || sameName ? h("small", {}, p.team,
              p.branch ? h("span", {}, TT.normalizeBranch(p.branch)) : null,
              sameName ? h("span", { className: "stats-player-no" }, "ID ", p.player_no) : null) : null,
            h("span", { className: "ledger-sr" }, "との対戦履歴"))),
          h("td", { className: "stats-count" }, h("b", {}, t.games), "回"),
          h("td", {}, record(t)),
          h("td", { className: "stats-rate" }, h("b", {}, t.rate + "%"),
            h("span", { className: "stats-ratio", "aria-hidden": "true" }, h("span", { style: { width: t.rate + "%" } }))));
      };
      return h("section", { className: "stats-opponents" },
        h("h2", {}, "対戦回数ランキング", h("small", {}, periodLabel(), top.length === 5 ? "・上位5人" : "")),
        top.length ? h("table", { "aria-label": periodLabel() + "の対戦回数上位5人と本人から見た勝敗" },
          h("thead", {}, h("tr", {}, ["順位", "対戦相手", "対戦数", "勝敗", "勝率"].map(x => h("th", { scope: "col" }, x)))),
          h("tbody", {}, top.map(row))) : h("p", { className: "stats-empty" }, "この期間に集計できる対戦はありません。"),
        h("p", { className: "stats-note" }, "不戦・要確認・ID未照合の相手は除外。ダブルスは相手ごとに1回。",
          top.length === 5 ? "同数は直近の対戦を優先します。" : ""));
    }
    // 個人の年度別・種目別・対戦相手別の成績を、選択中の条件で組み立てる。
    function overview(rec) {
      const g = periodGames();
      const byYear = groupBy(games().filter(x => x.year), x => x.year);
      const annual = [...byYear.entries()].sort((a, b) => b[0] - a[0]).map(([year, rows]) => ({ year, ...totals(rows) }));
      const scale = Math.max(1, ...annual.map(t => t.wins + t.losses));
      const yearRow = (t) => h("button", { type: "button", className: "stats-year", "data-year": t.year, "aria-current": String(t.year) === String(st.year) ? "true" : null },
        h("span", { className: "stats-label" }, h("b", {}, t.year), "年度"),
        h("span", { className: "stats-bar", "aria-hidden": "true" }, h("span", { style: { width: (100 * t.wins / scale) + "%" } }), h("span", { style: { width: (100 * t.losses / scale) + "%" } })),
        record(t), h("span", { className: "stats-count" }, h("b", {}, t.games), "試合"),
        h("span", { className: "stats-rate" }, "勝率 ", h("b", {}, t.games ? t.rate + "%" : "—")));
      const kinds = statsByEvent(g, rec.full.gender);
      const catRow = (t) => h("tr", {}, h("th", { scope: "row" }, t.event), h("td", {}, t.appearances + "大会"), h("td", {}, record(t)),
        h("td", { className: t.walkovers ? "stats-walkover" : null }, t.walkovers + "件"), h("td", {}, t.unresolved + "件"));
      const latest = [...groupBy(g, x => x.tid).values()].sort(byDateDesc).slice(0, 2);
      const tRow = (rows) => {
        const t = totals(rows), finish = bestFinish(rows);
        return h("button", { type: "button", className: "stats-tournament", "data-go-tournament": rows[0].tid },
          h("span", { className: "stats-event" }, h("time", { datetime: rows[0].date }, slash(rows[0].date)), h("strong", {}, rows[0].name)),
          h("span", { className: "stats-finish" }, finish ? h("strong", {}, finish) : null, t.games ? record(t) : null,
            t.walkovers ? h("span", { className: "stats-walkover" }, "不戦 " + t.walkovers + "件") : null,
            t.unresolved ? h("span", {}, "要確認 " + t.unresolved + "件") : null));
      };
      const aff = rec.affiliations;
      const affNode = aff.length
        ? h("dl", {}, aff.map(a => h("div", {}, h("dt", {}, a.end_date ? "過去" : "登録"),
          h("dd", {}, a.team, h("small", {}, " " + ((a.start_date || "").slice(0, 7) ? (a.start_date || "").slice(0, 7) + "から" : "") + (a.end_date ? a.end_date.slice(0, 7) + "まで" : ""))))))
        : h("dl", {}, h("div", {}, h("dt", {}, "登録"), h("dd", {}, rec.full.team || "所属未登録")));
      const latestTeam = rec.full.display_team
        ? h("dl", {}, h("div", {}, h("dt", {}, "最新大会"), h("dd", {}, rec.full.display_team,
          h("small", {}, " " + slash(rec.full.latest_tournament_team_date)))))
        : rec.full.latest_tournament_team_conflict
          ? h("p", { className: "stats-note" }, "最新日の出場所属が複数あるため、登録所属を表示しています。")
          : null;
      const j = rec.jtta;
      return h("div", { className: "stats-pane" }, h("div", { className: "stats-grid" },
        h("section", { className: "stats-annual" }, h("h2", {}, "年度別の勝敗"),
          annual.length ? annual.map(yearRow) : h("p", { className: "stats-empty" }, "試合の記録はありません。"),
          h("p", { className: "stats-note" }, "年度別の試合数と勝率から不戦・要確認を除いています。")),
        opponentRanking(g),
        h("section", { className: "stats-categories" }, h("h2", {}, "種目別の成績", h("small", {}, periodLabel())),
          g.length ? h("table", { "aria-label": periodLabel() + "の種目別成績" },
            h("thead", {}, h("tr", {}, ["種目", "出場", "勝敗", "不戦", "要確認"].map(x => h("th", { scope: "col" }, x)))),
            h("tbody", {}, kinds.map(catRow))) : h("p", { className: "stats-empty" }, "この期間の試合記録はありません。")),
        h("section", { className: "stats-recent" }, h("h2", {}, "直近の大会", h("small", {}, periodLabel())),
          latest.length ? latest.map(tRow) : h("p", { className: "stats-empty" }, "この期間の出場記録はありません。")),
        h("section", { className: "stats-teams" }, h("h2", {}, "所属履歴"), latestTeam, affNode,
          rec.tournamentAffiliations.length ? h("details", { className: "stats-team-history" },
            h("summary", {}, "大会当時の所属（" + rec.tournamentAffiliations.length + "件）"),
            h("ul", { "aria-label": "出場大会と当時の所属" }, rec.tournamentAffiliations.map(a => h("li", {},
              h("time", { datetime: a.date }, slash(a.date)),
              h("strong", { className: "stats-team-event" }, a.tournament_name),
              h("span", { className: "stats-team-name" }, a.team))))) : null,
          h("h2", { className: "pl-sub" }, "JTTA Park 登録"),
          j && j.jtta_id ? h("dl", {}, h("div", {}, h("dt", {}, "会員ID"), h("dd", {}, j.jtta_id)),
            h("div", {}, h("dt", {}, "状態"), h("dd", {}, j.verified ? "確認済　" + (j.verified_at || "") + (j.verified_by ? "・" + j.verified_by : "") : "未確認")))
            : h("p", { className: "stats-empty" }, "未登録(未確認)です。編集で入力できます。"))));
    }

    // ── 編集 ──
    const GENDERS = [["", "未設定"], ["male", "男子"], ["female", "女子"]];
    const CATEGORIES = [["general", "一般"], ["elementary", "小学生"], ["junior", "中学生"], ["high", "高校生"], ["student", "学生"]];
    function editForm(rec) {
      const p = rec.full, j = rec.jtta || {};
      const f = { name: p.name || "", furigana: p.furigana || "", team: p.team || "", branch: p.branch || "", gender: p.gender || "", category: p.category || "general" };
      const inp = (key, label, extra) => h("label", {}, label, h("input", Object.assign({ name: key, value: f[key], maxlength: "60", autocomplete: "off" }, extra || {})));
      const effective = h("input", { type: "date", name: "effective" });
      const effectiveRow = h("label", { className: "pl-effective", hidden: "" }, "所属の変更日", effective);
      const hint = h("p", { className: "note", role: "status" }, "選手ID(6桁)は変更できません。");
      const msg = h("p", { className: "note", role: "alert" });
      const jid = h("input", { type: "text", name: "jtta", value: j.jtta_id || "", autocomplete: "off", inputmode: "numeric", maxlength: "30", "aria-describedby": "plJHint" });
      const jchk = h("input", { type: "checkbox", name: "verified" }); jchk.checked = !!j.verified;
      const jhint = h("p", { className: "note", id: "plJHint", role: "status" }, "JTTA Parkの会員IDは9桁の半角数字です。IDを入れただけでは確認済みになりません。IDを消すと確認済みも外れます。");
      const form = h("form", { className: "pl-editform", autocomplete: "off" });
      const val = (n) => (form.elements[n] ? form.elements[n].value.trim() : "");
      const values = () => ({ name: val("name"), furigana: val("furigana"), team: val("team"), branch: val("branch"), gender: val("gender"), category: val("category"),
        effective: val("effective"), jtta: cleanId(jid.value), verified: jchk.checked });
      const labels = { name: "氏名", furigana: "ふりがな", team: "所属", branch: "支部", gender: "性別", category: "区分", jtta: "JTTA会員ID", verified: "JTTA登録" };
      const shown = { gender: (v) => (GENDERS.find(x => x[0] === v) || [])[1] || v, category: (v) => (CATEGORIES.find(x => x[0] === v) || [])[1] || v,
        verified: (v) => (v ? "確認済" : "未確認") };
      const before = { name: f.name, furigana: f.furigana, team: f.team, branch: f.branch, gender: f.gender, category: f.category, jtta: j.jtta_id || "", verified: !!j.verified };
      const changedKeys = () => { const v = values(); return Object.keys(labels).filter(k => v[k] !== before[k]); };
      form.__changed = () => changedKeys().length > 0;
      const sync = (e) => {
        const v = values();
        const teamChanged = v.team !== before.team;
        effectiveRow.hidden = !teamChanged; effective.required = teamChanged;
        if (!jid.value.trim()) { jchk.checked = false; jchk.disabled = true; } else jchk.disabled = false;
        if (e && e.target === jid && v.jtta !== before.jtta) jchk.checked = false;
        hint.textContent = v.jtta && !/^[0-9]{9}$/.test(v.jtta) ? "形式が違います(JTTAの会員IDは9桁の半角数字です)。保存はできます。" : "選手ID(6桁)は変更できません。";
      };
      form.addEventListener("input", sync);
      form.append(
        h("h2", {}, "登録情報の編集"),
        h("div", { className: "edit-grid" }, inp("name", "氏名", { required: "" }), inp("furigana", "ふりがな"), inp("team", "登録所属"), effectiveRow, inp("branch", "支部"),
          h("label", {}, "性別", h("select", { name: "gender" }, GENDERS.map(([v, l]) => h("option", { value: v, selected: f.gender === v ? "" : null }, l)))),
          h("label", {}, "区分", h("select", { name: "category" },
            CATEGORIES.concat(CATEGORIES.some(x => x[0] === f.category) ? [] : [[f.category, f.category]]).map(([v, l]) => h("option", { value: v, selected: f.category === v ? "" : null }, l))))),
        h("p", { className: "note" }, "所属を変更しても、過去の戦績には大会当時の所属が残ります。"),
        h("h3", {}, "JTTA Park"),
        h("div", { className: "jtta-block" },
          h("dl", { className: "jtta-viewbox" },
            h("div", {}, h("dt", {}, "会員ID"), h("dd", {}, j.jtta_id || "未登録")),
            h("div", {}, h("dt", {}, "確認状態"), h("dd", {}, jttaMark(!!j.verified), j.verified ? "　" + (j.verified_at || "") + (j.verified_by ? "・" + j.verified_by : "") : "")),
            h("div", {}, h("dt", {}, "氏名・ふりがな"), h("dd", {}, "上の欄(JTTA Parkの表記)"))),
          h("button", { type: "button", className: "pl-jedit", onClick: (e) => {
            form.querySelector(".jtta-viewbox").hidden = true; form.querySelector(".jtta-input").hidden = false; e.currentTarget.hidden = true; jid.focus(); } }, "JTTA登録を編集"),
          h("div", { className: "jtta-input", hidden: "" },
            h("div", { className: "edit-grid" }, h("label", {}, "JTTA会員ID(9桁の半角数字)", jid),
              h("label", { className: "check" }, jchk, "JTTA Parkで登録を確認した")))),
        jhint, hint, msg,
        h("div", { className: "form-actions" },
          h("button", { type: "button", onClick: () => guard(() => switchTab("matches")) }, "戻る"),
          h("button", { type: "submit", className: "primary" }, "変更内容を確認")));
      sync();
      form.addEventListener("submit", (e) => {
        e.preventDefault(); msg.textContent = "";
        const v = values(), keys = changedKeys();
        if (!v.name) { msg.textContent = "氏名は必須です。"; return; }
        if (v.team !== before.team && !v.effective) { msg.textContent = "所属を変えるときは、変更日を入れてください。"; return; }
        if (!keys.length) { hint.textContent = "変更した項目はありません。"; return; }
        const label = (k, x) => (shown[k] ? shown[k](x) : x) || "未登録";
        const list = h("dl", { className: "diff" }, keys.flatMap(k => [h("dt", {}, labels[k]),
          h("dd", {}, h("del", {}, label(k, before[k])), h("strong", {}, label(k, v[k])), k === "team" ? h("small", {}, v.effective + "から") : null)]));
        const save = h("button", { type: "button", className: "primary" }, "保存する");
        save.addEventListener("click", async () => {
          save.disabled = true;
          try { await commit(rec, v, keys, before); dialog.close(); }
          catch (err) { save.disabled = false; toast("保存失敗: " + (err.message || err), "err"); }
        });
        modal("変更内容の確認", h("div", {}, h("p", { className: "diff-person" }, p.name + "　選手ID " + playerNumber(p)), list,
          h("p", {}, "変更を履歴に追加します。"),
          h("div", { className: "form-actions" }, h("button", { type: "button", "data-close": "" }, "入力に戻る"), save)));
      });
      const history = root.KTTARecordHistory ? root.KTTARecordHistory.create("player", p.id) : null;
      return h("div", {}, form, history ? h("div", { className: "pl-history" }, h("h3", {}, "編集の履歴"), history) : null);
    }
    async function commit(rec, v, keys, before) {
      const p = rec.full;
      const changes = { base_fields: {} };
      for (const k of keys) {
        if (k === "jtta" || k === "verified") {
          changes.membership = { jtta_id: v.jtta, verified: v.verified, base_id: before.jtta, base_verified: before.verified };
        } else {
          changes[k] = v[k];
          changes.base_fields[k] = p[k] || "";
        }
      }
      if (keys.includes("team")) changes.effective = v.effective;
      const r = await api.put("/api/players/" + p.id + "?view=ledger", changes);
      if (!r?.ok) throw new Error(r?.error || "保存結果を確認できませんでした");
      const w = (r.warnings || []).map(x => x.type === "duplicate_id" ? "同じ会員IDが他の選手にも登録されています" : x.type === "format" ? "会員IDの形式が違います(9桁の半角数字)" : "").filter(Boolean);
      const warn = w.length ? w.join("。") + "。確認してください。" : "";
      toast("保存しました。変更を履歴に追加しました。" + warn, "ok");
      const row = (A.state.players || []).find(x => x.id === p.id);
      await Promise.all([changes.membership && loadSummary(), loadDetail(p.id, true)]);
      if (row && st.cache.has(p.id)) Object.assign(row, st.cache.get(p.id).full);
      if (p.id !== st.sel) return;
      indexRoster(); renderRoster(); markCurrent(p.id); switchTab("overview"); root.scrollTo(0, 0);
    }

    // ── 試合の詳細 ──
    function showMatch(id) {
      const g = games().find(x => x.id === id); if (!g) return;
      const p = cur().full;
      modal("試合詳細", h("div", { className: "game" },
        h("time", {}, slash(g.date)), h("h3", {}, g.name), h("p", {}, g.event + "　" + g.round),
        h("div", { className: "big-score", "data-result": g.result }, h("b", {}, RESULT[g.result]), " " + scoreText(g)),
        h("dl", {}, h("dt", {}, "本人" + (g.pair ? "・ペア" : "")), h("dd", {}, (g.formerName || p.name) + (g.pair ? "・" + g.pair : ""), h("small", {}, "本人の当時の所属　" + (g.team || "記録なし"))),
          h("dt", {}, "対戦相手"), h("dd", {}, g.opponent, h("small", {}, g.club)))));
    }

    // ── 印刷・PDF(A4縦。プレビューと実際の出力は同じ紙面) ──
    function showPrint() {
      const rec = cur(); if (!rec) return;
      const p = rec.full, g = matching(), t = totals(periodGames()), j = rec.jtta;
      const name = periodName();
      const limited = !!(st.mq.trim() || st.event || st.outcome);
      const scope = periodLabel() + (limited ? "・絞り込み: " + [st.mq.trim() && "「" + st.mq.trim() + "」", st.event, st.outcome && RESULT[st.outcome]].filter(Boolean).join("・") : "");
      const identityBox = h("input", { type: "checkbox", "data-report": "identity" });
      const blocks = {
        identity: ["氏名・所属", () => h("section", {}, h("h3", {}, name), h("p", {}, [nameCaption(p, name), displayedTeam(p), p.branch].filter(Boolean).join("　") + "　選手ID " + playerNumber(p)))],
        jtta: ["JTTA固有ID", () => h("section", {}, h("p", {}, "JTTA会員ID　" + ((j && j.jtta_id) || "未登録") + "(" + (j && j.verified ? "確認済" : "未確認") + ")"))],
        stats: ["スタッツ", () => h("section", {}, h("h3", {}, periodLabel() + "のスタッツ"),
          h("p", {}, t.appearances + "大会出場　" + t.wins + "勝 " + t.losses + "敗　勝率 " + (t.games ? t.rate + "%" : "—") + "(" + t.games + "試合中)　不戦 " + t.walkovers + "件　要確認 " + t.unresolved + "件"))],
        records: ["戦績", () => h("section", {}, h("h3", {}, (limited ? "抽出した戦績" : "大会別の戦績") + "　" + g.length + "試合"),
          g.length ? h("table", {}, h("thead", {}, h("tr", {}, ["種目", "回戦", "対戦相手", "勝敗", "ゲーム"].map(n => h("th", { scope: "col" }, n)))),
            [...groupBy(g, x => x.tid).values()].sort(byDateDesc).map(rows => h("tbody", {},
              h("tr", {}, h("th", { colspan: "5", scope: "rowgroup" }, slash(rows[0].date) + "　" + rows[0].name)),
              rows.slice().sort((a, b) => kindOf(a.event) - kindOf(b.event) || a.event.localeCompare(b.event, "ja") || a.order - b.order)
                .map(x => h("tr", {}, h("td", {}, x.event, x.formerName && name !== x.formerName && identityBox.checked ? h("small", {}, "　" + x.formerName) : null), h("td", {}, x.round), h("td", {}, x.opponent), h("td", {}, RESULT[x.result]), h("td", {}, scoreText(x))))))) : h("p", {}, "条件に合う試合がありません。"))],
      };
      const boxes = Object.entries(blocks).map(([k, [title]]) => { const c = k === "identity" ? identityBox : h("input", { type: "checkbox", "data-report": k }); c.checked = k !== "jtta"; return [k, title, c]; });
      const preview = h("div", { className: "preview-page" });
      const printBtn = h("button", { type: "button", className: "primary" }, "印刷・PDF保存");
      const sheet = (on, cls) => h("section", { className: "paper" + cls }, h("header", {}, h("strong", {}, "選手戦績"), h("span", {}, scope + "　釧路卓球協会")), on.map(k => blocks[k][1]()));
      const update = () => {
        const on = boxes.filter(([, , c]) => c.checked).map(([k]) => k);
        printBtn.disabled = !on.length;
        const dense = g.length > 20 ? " dense" : "";
        preview.replaceChildren(on.length ? sheet(on, dense) : h("p", {}, "載せる項目を選択してください。"));
        paperOnly.replaceChildren(on.length ? sheet(on, dense) : "");
      };
      const fs = h("fieldset", {}, h("legend", {}, "載せる項目"), boxes.map(([, title, c]) => h("label", { className: "check" }, c, title)), printBtn, h("small", {}, "A4縦・" + scope));
      fs.addEventListener("change", update);
      printBtn.addEventListener("click", () => {
        const previous = document.title;
        const restore = () => { document.title = previous; };
        document.title = identityBox.checked ? root.playerMatchReportTitle(name) : "個人明細";
        root.addEventListener("afterprint", restore, { once: true });
        try { root.print(); }
        catch (e) { root.removeEventListener("afterprint", restore); restore(); throw e; }
      });
      modal("印刷・PDFプレビュー", h("div", { className: "report-layout" }, fs, preview), "is-print");
      update();
    }

    // ── JTTA一括紐づけ(オーナー) ──
    function openBulk() {
      const ta = h("textarea", { placeholder: "JTTA Parkの会員一覧CSVを下のボタンで選ぶか、ここへ貼り付け。列名「会員ID・姓・名・姓(カナ)・名(カナ)」を自動で見つけます(状況・請求などその他の列は使いません)。見出しの無い表は 氏名 / ふりがな / 会員ID の3列で貼れます。", rows: "6", "aria-label": "貼り付け欄" });
      const file = h("input", { type: "file", accept: ".csv,.tsv,.txt", "aria-label": "JTTA Parkの会員一覧CSVを選ぶ" });
      // 文字コードはUTF-8(BOM付き可)とShift_JISの両方に対応。Excelの表はそのまま貼り付けるか、CSVで保存して選ぶ。
      file.addEventListener("change", () => { const f = file.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => { ta.value = root.JttaCsv.decode(r.result); }; r.readAsArrayBuffer(f); });
      const mark = h("input", { type: "checkbox" });
      const out = h("div", {});
      const applyBtn = h("button", { type: "button", disabled: "" }, "この内容で紐づける");
      let rows = [], choices = {};
      modal("JTTA Park登録の一括紐づけ", h("div", { className: "pl-bulk" },
        h("p", { className: "note" }, "表の氏名・ふりがなはJTTA Parkの正式な表記として扱い、紐づけた選手の氏名・ふりがなをその表記に更新します(変更前後を下の表で確認できます)。すでにそのJTTA IDで紐づいている選手、氏名とふりがなが両方一致する選手は自動で見つけます。氏名だけ・ふりがなだけが一致する候補は、選んだ行だけ更新します。同じ表を何度流しても結果は変わりません。"),
        ta, h("div", { style: { margin: "8px 0" } }, file),
        h("label", { className: "check" }, mark, "CSVに載っていた人は確認済にする(JTTA Parkで確認済みの一覧のときだけ。通常は付けず、運営が個別に確認します)"),
        out,
        h("div", { className: "form-actions" }, h("button", { type: "button", className: "primary", onClick: preview }, "内容を確認する"), applyBtn)), "is-bulk");
      applyBtn.addEventListener("click", apply);
      async function preview() {
        rows = root.JttaCsv.toRows(ta.value).rows;
        if (!rows.length) { out.replaceChildren(h("p", { className: "empty" }, "読み取れる行がありません。")); return; }
        try {
          const r = await api.post("/api/players/jtta/import", { rows, dry_run: true });
          if (r.error) throw new Error(r.error);
          choices = {};
          const label = { match: "紐づけ", multiple: "要選択", none: "見つからない", invalid: "対象外" };
          const chg = (c) => !c || (!c.name && !c.furigana) ? "表記の変更なし" : [c.name ? "氏名 " + c.name[0] + " → " + c.name[1] : "", c.furigana ? "ふりがな " + c.furigana[0] + " → " + c.furigana[1] : ""].filter(Boolean).join(" / ");
          out.replaceChildren(
            h("div", { className: "counts" }, ["match", "multiple", "none", "invalid"].map(k => h("span", {}, label[k] + " " + (r.counts[k] || 0) + "件"))),
            h("div", { className: "bulk-scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["状態", "JTTAの氏名", "会員ID", "紐づけ先・更新内容"].map(x => h("th", {}, x)))),
              h("tbody", {}, r.rows.map((x, i) => h("tr", {}, h("td", {}, label[x.status] || x.status), h("td", {}, rows[i].name), h("td", {}, rows[i].jtta_id || ""),
                h("td", {}, x.status === "multiple"
                  ? h("select", { "aria-label": rows[i].name + "の紐づけ先", onChange: (e) => { if (e.target.value) choices[i] = e.target.value; else delete choices[i]; } },
                    h("option", { value: "" }, "選ばない(紐づけない)"), (x.candidates || []).map(c => h("option", { value: c.id }, (c.name || "") + "(" + (c.team || "所属なし") + "・ID " + playerNumber(c) + ")　" + chg(c.changes))))
                  : x.player ? (x.player.team || "所属なし") + "・ID " + playerNumber(x.player) + "　" + chg(x.changes) + (x.notes && x.notes.length ? "　" + x.notes.join(" / ") : "") : (x.notes || []).join(" / "))))))));
          applyBtn.disabled = !(r.counts.match || r.counts.multiple);
        } catch (e) { out.replaceChildren(h("p", { className: "note", role: "alert" }, "確認に失敗しました: " + (e.message || e))); }
      }
      async function apply() {
        applyBtn.disabled = true;
        try {
          const r = await api.post("/api/players/jtta/import", { rows, choices, mark_verified: mark.checked });
          if (r.error) throw new Error(r.error);
          toast("紐づけました(更新" + r.applied + "件・氏名/ふりがなの更新" + (r.renamed || 0) + "件・変化なし" + r.unchanged + "件)", "ok");
          dialog.close();
          await A.loadList("players", true);
          await refresh();
        } catch (e) { applyBtn.disabled = false; toast("失敗: " + (e.message || e), "err"); }
      }
    }

    // ── 詳細の組み立て ──
    function skeleton() {
      return h("div", { className: "loading", "aria-busy": "true" }, h("button", { type: "button", "data-back": "" }, "選手一覧へ戻る"), h("h2", {}, "戦績を読み込み中"), [0, 1, 2, 3, 4, 5].map(() => h("i")));
    }
    function renderDetail() {
      if (!st.sel) {
        detailEl.replaceChildren(h("div", { className: "content" }, h("p", { className: "empty" }, "左の一覧から選手を選ぶと、戦績・スタッツ・編集が開きます。")));
        return;
      }
      const rec = cur(), status = st.status.get(st.sel);
      if (!rec) {
        detailEl.replaceChildren(h("div", { className: "content" }, status === "error"
          ? h("div", { className: "empty", role: "alert" }, h("h2", {}, "読み込めませんでした"), h("p", {}, "通信に失敗しました。戦績が0件という意味ではありません。"),
            h("button", { type: "button", "data-retry": "" }, "再試行"), h("button", { type: "button", "data-back": "" }, "選手一覧へ戻る"))
          : skeleton()));
        pinned.hidden = true;
        return;
      }
      if (st.year === null) { const y = years(); st.year = y.length ? String(y[0]) : ""; }
      const body = st.tab === "edit" ? editForm(rec) : h("div", {}, tools(), st.tab === "overview" ? overview(rec) : h("div", { className: "pl-records" }, recordsNode()));
      detailEl.replaceChildren(hero(rec), menu(), h("div", { className: "content" }, body));
      observeHeader();
    }
    const io = root.IntersectionObserver ? new root.IntersectionObserver(([en]) => {
      pinned.hidden = !mobile.matches || st.pane === "list" || en.boundingClientRect.bottom > 0;
    }) : null;
    function observeHeader() {
      if (!io) return;
      io.disconnect(); pinned.hidden = true;
      const id = detailEl.querySelector(".identity");
      if (id && mobile.matches && st.pane === "detail") io.observe(id);
    }
    mobile.addEventListener("change", () => { mainEl.dataset.pane = st.pane; observeHeader(); });

    let historyRequest = 0;
    pageEl.addEventListener("ktta-history-changed", async () => {
      const id = st.sel, rec = cur(), request = ++historyRequest;
      for (const key of st.cache.keys()) if (key !== id) st.cache.delete(key);
      if (!rec) return;
      try {
        const next = await api.get("/api/players/" + id + "/match-records?view=ledger");
        if (next?.player?.id !== id || !Array.isArray(next.matches) || !Array.isArray(next.tournament_affiliations) ||
            request !== historyRequest || st.cache.get(id) !== rec) return;
        const rows = next.matches.map((m, i) => toGame(id, m, i));
        if (JSON.stringify([rows, next.tournament_affiliations]) === JSON.stringify([rec.games, rec.tournamentAffiliations])) return;
        rec.games = rows;
        rec.tournamentAffiliations = next.tournament_affiliations;
        for (const target of [rec.full,(A.state.players || []).find(p => p.id === id)].filter(Boolean)) {
          for (const key of ["display_team","latest_tournament_team_date","latest_tournament_team_conflict"]) {
            if (Object.hasOwn(next.player,key)) target[key] = next.player[key];
            else delete target[key];
          }
        }
        indexRoster(); renderRoster(); markCurrent(st.sel);
        if (st.sel === id && st.pane === "detail" && st.tab !== "edit" && !dialog.open) {
          const historyOpen = detailEl.querySelector(".stats-team-history")?.open;
          renderDetail();
          if (historyOpen) detailEl.querySelector(".stats-team-history")?.setAttribute("open","");
        }
      } catch (_) { /* 最後に読めた戦績と所属履歴を残す */ }
    });

    // ── 操作 ──
    pageEl.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b || !pageEl.contains(b) || dialog.contains(b)) return;
      if (b.type === "submit") return;
      const d = b.dataset;
      const run = (fn) => { if (b.classList.contains("pl-toprint")) fn(); else guard(fn); };
      if (d.person) return run(() => enterDetail(d.person));
      if (b.classList.contains("pl-golist") || "back" in d) return run(backToList);
      if ("clearList" in d) { rosterInput.value = ""; clearFilters(); rosterInput.focus(); return; }
      if ("retry" in d) { const id = st.sel; return (async () => { st.status.delete(id); renderDetail(); await loadDetail(id, true); if (st.sel === id) renderDetail(); })(); }
      if (d.tab) return run(() => { switchTab(d.tab); detailEl.querySelector(".actions [aria-current]")?.focus({ preventScroll: true }); });
      if ("year" in d) return run(() => setYear(d.year));
      if (b.classList.contains("pl-mfilter")) {
        const box = detailEl.querySelector(".pl-mtools"), on = box.classList.toggle("expanded");
        st.filters = on; b.setAttribute("aria-expanded", String(on));
        const r = detailEl.querySelector(".pl-refine"); if (r) r.hidden = !on;
        const mo = detailEl.querySelector(".pl-more"); if (mo) mo.setAttribute("aria-expanded", String(on));
        if (on) { const t = detailEl.querySelector(".pl-ftext"); if (t) t.focus({ preventScroll: true }); }
        return;
      }
      if (b.classList.contains("pl-more")) {
        st.filters = !st.filters; const r = detailEl.querySelector(".pl-refine"); if (r) r.hidden = !st.filters; b.setAttribute("aria-expanded", String(st.filters)); return;
      }
      if ("reset" in d || "goTournament" in d) {
        Object.assign(st, { mq: "", event: "", outcome: "", filters: false });
        if (!periodGames().length) st.year = "";
        switchTab("matches");
        if ("goTournament" in d) {
          const t = detailEl.querySelector("[data-tournament='" + d.goTournament + "']");
          if (t) { t.open = true; t.querySelector("summary").focus({ preventScroll: true }); t.scrollIntoView({ block: "start" }); }
        } else { const t = detailEl.querySelector(".pl-ftext"); if (t && t.offsetParent) t.focus({ preventScroll: true }); }
        return;
      }
      if (b.classList.contains("pl-toprint")) return openSheet(showPrint);
      if (d.match) return openSheet(() => showMatch(d.match));
      if (d.act === "bulk") return openBulk();
      if (d.act === "add") return A.editPlayer(null);
    });
    // 氏名の確認: 上下キーは検索後の候補の中だけで動く。自動で統合はしない。
    listEl.addEventListener("keydown", (e) => {
      if (e.isComposing || e.target.closest("select") || mobile.matches || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
      const rows = Array.from(rosterEl.querySelectorAll(".person"));
      const i = rows.indexOf(e.target);
      const next = i < 0 ? rows[0] : rows[i + (e.key === "ArrowUp" ? -1 : 1)];
      if (next) { e.preventDefault(); guard(() => { select(next.dataset.person, { keyboard: true }); next.scrollIntoView({ block: "nearest" }); }); }
    });

    function renderToolbar() {
      const owner = !!(A.session && A.session.owner);
      const actions = () => h("div", { className: "player-actions" },
          owner ? h("button", { type: "button", "data-act": "bulk" }, "JTTA一括紐づけ") : null,
          h("button", { type: "button", "data-act": "add" }, "選手を追加"));
      toolbar.replaceChildren(actions(),
        h("span", { className: "muted" }, "JTTA IDは管理画面だけに表示されます。公開画面には出ません。"));
      const menu = actions();
      const preview = document.querySelector("#tab-players .card-head a");
      menu.append(h("button", { type: "button", onClick: () => A.setPlayerMode("legacy") }, "従来の一覧（整備ツール）"));
      if (preview) menu.append(preview.cloneNode(true));
      mobileTools.append(menu);
      menu.addEventListener("click", () => { mobileTools.open = false; });
    }
    async function refresh() {
      indexRoster();
      const id = st.sel;
      if (id && !dirty()) {
        st.cache.clear();
        if (!roster.some(p => p.id === id)) {
          st.sel = ""; st.pane = mainEl.dataset.pane = "list"; pinned.hidden = true;
        }
        renderDetail();
        if (st.sel && st.pane === "detail") {
          loadDetail(id).then(() => { if (id === st.sel && !dirty()) renderDetail(); });
        }
      }
      await loadSummary(); renderRoster();
    }
    renderToolbar(); indexRoster(); renderRoster(); renderDetail();
    loadSummary().then(renderRoster);
    return { refresh, select };
  }

  root.KTTAPlayerLedger = { mount, icon, totals, bestFinish, toGame, fiscalYear, rosterGroups, topOpponents, statsByEvent };
})(typeof window !== "undefined" ? window : globalThis);
