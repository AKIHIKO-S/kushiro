"use strict";
// 選手DB 戦績台帳(2026-12-13 見本「A精錬」)+ JTTA Park登録の紐づけ。
// 管理画面の選手タブに差し込む。DOMは h() だけで組む(文字列でHTMLを組まない)。
// JTTA IDは管理画面専用。公開画面・公開APIには一切出さない(サーバー側は別表+許可リスト式)。
(function (root) {
  const TT = root.TT;
  const { h, api, toast, openModal } = TT;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const PAGE = 120;   // 名簿は先頭からこの人数ずつ描く(1000人超でも固まらない)

  function checkIcon() {
    const s = document.createElementNS(SVG_NS, "svg");
    s.setAttribute("viewBox", "0 0 12 12"); s.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", "M2 6.4l2.6 2.6L10 3.4"); p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-width", "1.8");
    p.setAttribute("stroke-linecap", "round"); p.setAttribute("stroke-linejoin", "round");
    s.appendChild(p);
    return s;
  }
  // 状態タグ: 確認済=緑+チェック+文字 / 未確認=灰の点線枠+文字 / 表記差あり=中立色。色だけに頼らない。
  function jttaTag(state) {
    if (state === "ok") return h("span", { className: "jtta-tag is-ok", title: "JTTA Parkで登録を確認済み" }, checkIcon(), "確認済");
    return h("span", { className: "jtta-tag is-none", title: "JTTA Parkでの登録確認がまだです" }, "未確認");
  }
  const fiscalYear = (d) => {
    const m = String(d || "").match(/^(\d{4})-(\d{2})/);
    if (!m) return 0;
    return +m[2] >= 4 ? +m[1] : +m[1] - 1;
  };
  // サーバーと同じ整形(前後の空白除去・全角数字を半角へ)。確認画面に保存後の姿を出すため。
  const cleanId = (v) => String(v || "").trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  const yearLabel = (y) => (y ? y + "年度" : "年度不明");
  const norm = (s) => (typeof root.normalizePlayerSearch === "function" ? root.normalizePlayerSearch(s) : String(s || "").toLowerCase());

  // ── 戦績の集計 ──
  function summarize(playerId, matches) {
    let win = 0, loss = 0;
    const byTournament = new Map(), byYear = new Map(), byEvent = new Map();
    for (const m of matches) {
      const d = root.describePlayerMatch(playerId, m);
      const y = fiscalYear(m.tournament_date);
      const evName = m.event || "種目不明";
      const t = byTournament.get(m.tournament_id) ||
        { id: m.tournament_id, label: m.tournament_label || "大会名不明", date: m.tournament_date || "", year: y, events: new Map(), best: "" };
      const evRows = t.events.get(evName) || [];
      evRows.push({ m, d }); t.events.set(evName, evRows);
      byTournament.set(m.tournament_id, t);
      const ye = byYear.get(y) || { year: y, win: 0, loss: 0 };
      const ee = byEvent.get(evName) || { event: evName, win: 0, loss: 0 };
      if (!d.walkover) {
        if (d.won) { win++; ye.win++; ee.win++; } else { loss++; ye.loss++; ee.loss++; }
      }
      byYear.set(y, ye); byEvent.set(evName, ee);
      if (/決勝/.test(m.round || "") && !/準/.test(m.round || "")) t.best = d.won ? "優勝" : (t.best || "準優勝");
    }
    const tournaments = [...byTournament.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return { win, loss, tournaments, years: [...byYear.values()].sort((a, b) => b.year - a.year),
      events: [...byEvent.values()].sort((a, b) => (b.win + b.loss) - (a.win + a.loss)) };
  }
  const rate = (w, l) => (w + l ? Math.round(w * 1000 / (w + l)) / 10 + "%" : "―");

  function mount(host, A) {
    const st = {
      q: "", jtta: "all", gender: "all", shown: PAGE, sel: "", tab: "records", year: "all", mq: "",
      summary: { verified: new Set(), linked: new Set() },
      cache: new Map(),   // playerId -> { full, matches, jtta, affiliations }
      mobileDetail: false,
    };
    const pageEl = h("div", { className: "pl show-roster" });
    host.replaceChildren(pageEl);

    const players = () => (A.state.players || []).filter(p => !p.merged_into);
    const stateOf = (id) => (st.summary.verified.has(id) ? "ok" : "none");

    async function loadSummary() {
      try {
        const r = await api.get("/api/players/jtta-summary");
        if (r && !r.error) st.summary = { verified: new Set(r.verified || []), linked: new Set(r.linked || []) };
      } catch (_) { /* 取れなくても台帳は使える(全員未確認の表示になる) */ }
    }
    async function loadDetail(id, force) {
      if (!force && st.cache.has(id)) return st.cache.get(id);
      const [full, matches, jtta, aff] = await Promise.all([
        api.get("/api/players/" + id).catch(() => null),
        api.get("/api/players/" + id + "/match-records").catch(() => []),
        api.get("/api/players/" + id + "/jtta").catch(() => null),
        api.get("/api/players/" + id + "/affiliations").catch(() => []),
      ]);
      const rec = {
        full: full && !full.error ? full : (players().find(p => p.id === id) || { id }),
        matches: Array.isArray(matches) ? matches : [],
        jtta: jtta && !jtta.error ? (jtta.jtta || null) : null,
        affiliations: Array.isArray(aff) ? aff : (aff && aff.affiliations) || [],
      };
      st.cache.set(id, rec);
      return rec;
    }

    // ── 名簿 ──
    function filtered() {
      const q = norm(st.q);
      let list = players();
      if (q) list = list.filter(p => String(p.player_no || "") === q || String(p.id) === st.q.trim() ||
        [p.name, p.furigana, p.team, p.branch, p.name_aliases].some(v => norm(v).includes(q)));
      if (st.gender !== "all") list = list.filter(p => p.gender === st.gender);
      if (st.jtta === "ok") list = list.filter(p => st.summary.verified.has(p.id));
      if (st.jtta === "none") list = list.filter(p => !st.summary.verified.has(p.id));
      return list.sort((a, b) => String(a.furigana || a.name).localeCompare(String(b.furigana || b.name), "ja"));
    }
    function rosterPane() {
      const list = filtered();
      const dup = new Map();
      for (const p of players()) dup.set(p.name, (dup.get(p.name) || 0) + 1);
      const rows = list.slice(0, st.shown).map(p => {
        const sameCount = dup.get(p.name) || 0;
        return h("button", { type: "button", className: "roster-row", "aria-current": p.id === st.sel ? "true" : null,
          onClick: () => select(p.id) },
          h("span", { className: "roster-person" },
            h("span", { className: "roster-line" },
              h("span", { className: "name" }, p.name),
              jttaTag(stateOf(p.id)),
              sameCount > 1 ? h("span", { className: "same-name" }, "同姓同名" + sameCount + "人") : null),
            h("span", { className: "team" }, [p.team, p.branch].filter(Boolean).join("・") || "所属未登録"),
            h("span", { className: "roster-meta" }, p.player_no ? "No." + p.player_no : "番号未付与")),
          // 大会数は小さく(氏名が一番目立つ)
          h("span", { className: "roster-total num" }, (p.appearances || 0) + "大会"));
      });
      return h("aside", { className: "directory", "aria-label": "選手名簿" },
        h("div", { className: "directory-header" }, h("h2", {}, "選手名簿"), h("small", {}, list.length + "人")),
        h("label", { className: "roster-field" }, h("span", {}, "探す"),
          h("input", { type: "search", value: st.q, placeholder: "ID・氏名・ふりがな・所属", id: "plQ",
            onInput: (e) => { st.q = e.target.value; st.shown = PAGE; renderRosterOnly(); } })),
        h("label", { className: "roster-field" }, h("span", {}, "JTTA Park登録"),
          h("select", { id: "plJ", onChange: (e) => { st.jtta = e.target.value; st.shown = PAGE; renderRosterOnly(); } },
            [["all", "すべて"], ["ok", "確認済のみ"], ["none", "未確認のみ"]].map(([v, l]) => h("option", { value: v, selected: st.jtta === v ? "" : null }, l)))),
        h("label", { className: "roster-field" }, h("span", {}, "性別"),
          h("select", { id: "plG", onChange: (e) => { st.gender = e.target.value; st.shown = PAGE; renderRosterOnly(); } },
            [["all", "全性別"], ["male", "男子"], ["female", "女子"]].map(([v, l]) => h("option", { value: v, selected: st.gender === v ? "" : null }, l)))),
        h("div", { className: "roster-guide" }, h("span", { className: "roster-keys" }, "ふりがな順"), h("span", {}, "氏名の右が JTTA 登録の状態")),
        h("div", { className: "roster-scroller", id: "plRoster" }, rows,
          list.length > st.shown
            ? h("button", { type: "button", className: "more-rows", onClick: () => { st.shown += PAGE; renderRosterOnly(); } }, "さらに表示(残り" + (list.length - st.shown) + "人)")
            : null,
          !list.length ? h("p", { className: "empty" }, "条件に合う選手がいません。") : null));
    }
    function renderRosterOnly() {
      const old = pageEl.querySelector(".directory");
      const active = document.activeElement;
      const focusId = active && active.id;
      const pos = active && active.selectionStart;
      const next = rosterPane();
      if (old) old.replaceWith(next);
      if (focusId) {
        const el = pageEl.querySelector("#" + focusId);
        if (el) { el.focus(); if (pos != null && el.setSelectionRange) try { el.setSelectionRange(pos, pos); } catch (_) { /* selectではない */ } }
      }
    }

    // ── 詳細 ──
    async function select(id) {
      st.sel = id; st.tab = "records"; st.year = "all"; st.mq = ""; st.mobileDetail = true;
      renderAll();
      await loadDetail(id);
      if (st.sel === id) renderAll();
    }
    function nameplate(rec, sum) {
      const p = rec.full || {};
      const j = rec.jtta;
      return h("div", { className: "nameplate" },
        h("div", {},
          h("div", { className: "identity-line" },
            h("h1", { tabindex: "-1" }, p.name || ""),
            h("div", { className: "identity-actions" },
              h("div", { className: "identity-id" }, p.player_no ? "選手No." : "選手ID", h("b", { className: "num" }, p.player_no || p.id || "")),
              h("button", { type: "button", className: "identity-edit", onClick: () => { st.tab = "edit"; renderAll(); } }, "情報を編集"))),
          h("div", { className: "nameplate-meta" },
            h("span", {}, p.furigana || "ふりがな未登録"), "　",
            h("span", {}, [p.team, p.branch].filter(Boolean).join("・") || "所属未登録"), "　",
            h("span", {}, "JTTA Park登録 "), jttaTag(j && j.verified ? "ok" : "none")),
          h("div", { className: "appearance" }, "出場 ", h("strong", {}, sum.tournaments.length + "大会"))),
        h("div", { className: "metric-strip" },
          h("div", { className: "metric-label" }, "通算成績"),
          h("div", { className: "metric-value" }, h("b", { className: "num" }, sum.win), h("small", {}, "勝"), h("b", { className: "num" }, sum.loss), h("small", {}, "敗")),
          h("div", { className: "rate" }, "勝率 ", rate(sum.win, sum.loss)),
          h("div", { className: "separation-note" }, "不戦勝・棄権は勝敗に数えません")));
    }
    function matchRow(r) {
      const { m, d } = r;
      return h("div", { className: "match", role: "row" },
        h("span", { className: "result " + (d.walkover ? "walkover" : d.won ? "win" : "loss") }, d.result),
        d.score ? h("span", { className: "game-score", "aria-label": d.score.join("対") }, d.score.join("–")) : h("span", { className: "game-score missing" }, "記録なし"),
        h("span", { className: "match-main" }, h("span", { className: "versus" }, "対"), h("strong", {}, d.opponent),
          d.partner ? h("span", { className: "match-self" }, "　ペア：" + d.partner) : null,
          h("span", { className: "opponent-team" }, d.opponentTeam)),
        h("span", { className: "round" }, m.round || ""),
        h("span", { className: "row-arrow", "aria-hidden": "true" }));
    }
    function recordsTab(rec, sum) {
      const years = ["all", ...sum.years.map(y => String(y.year))];
      const q = norm(st.mq);
      const visible = sum.tournaments.filter(t => st.year === "all" || String(t.year) === st.year).map(t => {
        if (!q) return { t, events: t.events };
        const ev = new Map();
        for (const [name, rows] of t.events) {
          const keep = rows.filter(({ m }) => root.filterPlayerMatchRecords([m], st.mq).length || norm(name).includes(q) || norm(t.label).includes(q));
          if (keep.length) ev.set(name, keep);
        }
        return { t, events: ev };
      }).filter(x => x.events.size);
      const count = visible.reduce((n, x) => n + [...x.events.values()].reduce((a, r) => a + r.length, 0), 0);
      return h("div", {},
        h("div", { className: "section-head" }, h("h2", {}, "過去の戦績"), h("span", { className: "return-count" }, count + "試合・" + visible.length + "大会")),
        h("div", { className: "years", role: "group", "aria-label": "年度" }, years.map(y =>
          h("button", { type: "button", "aria-current": st.year === y ? "true" : null, onClick: () => { st.year = y; renderAll(); } }, y === "all" ? "すべて" : yearLabel(+y)))),
        h("div", { className: "filters" },
          h("div", { className: "filter-bar" },
            h("input", { type: "search", id: "plMq", value: st.mq, placeholder: "大会名・種目・対戦相手・所属で絞り込み",
              onInput: (e) => { st.mq = e.target.value; renderAll("plMq"); } }))),
        visible.length ? visible.map(({ t, events }, i) => {
          const total = [...events.values()].reduce((a, r) => a + r.length, 0);
          return h("details", { className: "tournament", open: i === 0 || q ? "" : null },
            h("summary", {}, h("span", { className: "tournament-title" }, h("b", {}, t.label), h("time", {}, t.date || "")),
              h("span", { className: "tournament-meta" }, t.best ? h("span", { className: "best-finish" }, t.best) : null,
                h("span", { className: "tournament-count" }, total + "試合"))),
            h("div", { className: "match-head" }, h("span", {}, "勝敗"), h("span", {}, "ゲーム"), h("span", {}, "対戦"), h("span", {}, "回戦"), h("span")),
            [...events].map(([name, rows]) => h("div", {}, h("div", { className: "event-name" }, name), rows.map(matchRow))));
        }) : h("div", { className: "matches-empty" }, h("span", {}, st.mq || st.year !== "all" ? "条件に合う試合がありません。" : "この選手の戦績はまだありません。"),
          st.mq || st.year !== "all" ? h("button", { type: "button", onClick: () => { st.mq = ""; st.year = "all"; renderAll(); } }, "条件を解除") : null));
    }
    function statsTab(rec, sum) {
      const j = rec.jtta;
      const recent = sum.tournaments.slice(0, 2);
      const dl = (pairs) => h("dl", {}, pairs.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v))));
      return h("div", {},
        h("div", { className: "section-head" }, h("h2", {}, "スタッツ")),
        h("div", { className: "overview-grid" },
          h("section", {}, h("h3", {}, "年度別の成績"),
            sum.years.length ? sum.years.map(y => h("div", { className: "chart-row" },
              h("b", {}, yearLabel(y.year)),
              h("span", { className: "chart-bar", "aria-hidden": "true" },
                h("span", { className: "won", style: { flex: String(y.win || 0) } }), h("span", { className: "lost", style: { flex: String(y.loss || 0) } })),
              h("span", { className: "num" }, y.win + "勝" + y.loss + "敗"))) : h("p", { className: "empty" }, "記録がありません。")),
          h("section", { className: "overview-meta affiliations" }, h("h3", {}, "所属の履歴"),
            rec.affiliations.length ? dl(rec.affiliations.map(a => [(a.start_date || "不明").slice(0, 7), a.team + (a.end_date ? "(〜" + a.end_date.slice(0, 7) + ")" : "")])) : h("p", { className: "empty" }, "履歴はありません。"),
            h("div", { className: "jtta-view" }, h("h3", {}, "JTTA Park 登録"),
              j && j.jtta_id ? dl([["ID", j.jtta_id || "―"],
                ["状態", j.verified ? "確認済　" + (j.verified_at || "") + (j.verified_by ? "・" + j.verified_by : "") : "未確認"]])
                : h("p", { className: "empty" }, "未登録(未確認)です。編集タブで入力できます。"),
              null)),
          h("section", { className: "event-stats" }, h("h3", {}, "種目別の成績"),
            sum.events.length ? h("table", {}, h("thead", {}, h("tr", {}, ["種目", "勝", "敗", "勝率"].map(x => h("th", {}, x)))),
              h("tbody", {}, sum.events.map(e => h("tr", {}, h("th", { scope: "row" }, e.event), h("td", {}, e.win), h("td", {}, e.loss), h("td", {}, rate(e.win, e.loss))))))
              : h("p", { className: "empty" }, "記録がありません。")),
          // 直近2大会(見本の追加修正: 空いた余白に最近の大会を出す)
          h("section", { className: "recent-tournaments" }, h("h3", {}, "直近の大会"),
            recent.length ? h("ul", {}, recent.map(t => {
              const all = [...t.events.values()].flat().filter(r => !r.d.walkover);
              const w = all.filter(r => r.d.won).length;
              return h("li", {}, h("time", {}, t.date || "日付不明"), h("b", {}, t.label), t.best ? h("span", { className: "best-finish" }, t.best) : null, h("span", { className: "num" }, w + "勝" + (all.length - w) + "敗"));
            })) : h("p", { className: "empty" }, "出場した大会がありません。"))));
    }

    // ── 編集 ──
    function editTab(rec) {
      const p = rec.full, j = rec.jtta || {};
      const f = { name: p.name || "", furigana: p.furigana || "", team: p.team || "", gender: p.gender || "", category: p.category || "general" };
      const inp = (key, label) => h("label", {}, h("span", {}, label), h("input", { type: "text", value: f[key], "data-k": key }));
      const msg = h("p", { className: "edit-message", role: "alert" });
      const jid = h("input", { type: "text", value: j.jtta_id || "", id: "jId", autocomplete: "off", inputmode: "numeric", placeholder: "JTTA固有ID(全角数字は半角に直ります)" });
      const jchk = h("input", { type: "checkbox", id: "jOk" }); jchk.checked = !!j.verified;
      const syncChk = () => { if (!jid.value.trim()) jchk.checked = false; jchk.disabled = !jid.value.trim(); };
      const idWarn = h("p", { className: "form-note", hidden: "", role: "status" });
      const checkFormat = () => {
        const v = cleanId(jid.value);
        idWarn.hidden = !v || /^[0-9]{9}$/.test(v);
        idWarn.textContent = "形式が違います(JTTAの会員IDは9桁の半角数字です)。保存はできます。";
      };
      jid.addEventListener("input", () => { syncChk(); checkFormat(); }); syncChk();
      // 普段は表示欄。「編集」を押すと入力欄になる(押し間違いで書き換えない)。
      const viewBox = h("dl", { className: "jtta-viewbox" },
        h("div", {}, h("dt", {}, "会員ID"), h("dd", { className: "num" }, j.jtta_id || "未登録")),
        h("div", {}, h("dt", {}, "確認状態"), h("dd", {}, jttaTag(j.verified ? "ok" : "none"), j.verified ? "　" + (j.verified_at || "") + (j.verified_by ? "・" + j.verified_by : "") : "")),
        h("div", {}, h("dt", {}, "氏名・ふりがな"), h("dd", {}, "選手情報(上の欄)がJTTA Parkの表記です")));
      const editBox = h("div", { hidden: "" },
        h("label", {}, h("span", {}, "JTTA会員ID(9桁の半角数字)"), jid),
        idWarn,
        h("label", { className: "check-row" }, jchk, "JTTA Parkで登録を確認した"));
      const editBtn = h("button", { type: "button", onClick: (e) => { editBox.hidden = false; viewBox.hidden = true; e.currentTarget.hidden = true; jid.focus(); } }, "JTTA登録を編集");
      const gather = () => {
        const base = {};
        pageEl.querySelectorAll("[data-k]").forEach(el => { base[el.dataset.k] = el.value.trim(); });
        return base;
      };
      const diffRows = (cur, nxt) => {
        const out = [];
        for (const [label, a, b] of [["氏名", p.name || "", cur.name], ["ふりがな", p.furigana || "", cur.furigana], ["所属", p.team || "", cur.team],
          ["性別", p.gender || "", cur.gender], ["区分", p.category || "", cur.category],
          ["JTTA ID", j.jtta_id || "", nxt.id],
          ["JTTA確認", j.verified ? "確認済" : "未確認", nxt.verified ? "確認済" : "未確認"]]) {
          if (String(a) !== String(b)) out.push([label, a, b]);
        }
        return out;
      };
      const save = () => {
        msg.textContent = "";
        const cur = gather();
        if (!cur.name) { msg.textContent = "氏名は必須です。"; return; }
        const nxt = { id: cleanId(jid.value), verified: jchk.checked };
        const diff = diffRows(cur, nxt);
        if (!diff.length) { toast("変更はありません", "ok"); return; }
        const bg = openModal("変更内容の確認",
          h("div", { className: "pl-dialog" },
            h("p", { className: "form-note" }, "保存すると、ここに出ている項目だけが変わります。"),
            h("table", { className: "edit-diff" }, h("thead", {}, h("tr", {}, h("th", {}, "項目"), h("th", {}, "変更前"), h("th", {}, "変更後"))),
              h("tbody", {}, diff.map(([k, a, b]) => h("tr", {}, h("th", { scope: "row" }, k), h("td", {}, h("del", {}, a || "(空)")), h("td", {}, h("strong", {}, b || "(空)"))))))),
          h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
            h("button", { type: "button", className: "btn", onClick: async (e) => {
              e.target.disabled = true;
              try {
                if (diff.some(([k]) => !k.startsWith("JTTA"))) {
                  const r = await api.put("/api/players/" + p.id, Object.assign({}, cur, {
                    branch: p.branch || "",
                    base_fields: { name: p.name || "", furigana: p.furigana || "", team: p.team || "", branch: p.branch || "",
                      gender: p.gender || "", category: p.category || "", note: p.note || "", appearances: p.appearances || 0 } }));
                  if (r && r.error) throw new Error(r.error);
                }
                let warn = "";
                if (diff.some(([k]) => k.startsWith("JTTA"))) {
                  const r = await api.put("/api/players/" + p.id + "/jtta", { jtta_id: nxt.id, verified: nxt.verified });
                  if (r && r.error) throw new Error(r.error);
                  const w = (r.warnings || []).map(x => x.type === "duplicate_id" ? "同じ会員IDが他の選手にも登録されています" : x.type === "format" ? "会員IDの形式が違います(9桁の半角数字)" : "").filter(Boolean);
                  if (w.length) warn = w.join("。") + "。確認してください。";
                }
                bg.remove();
                toast("保存しました。" + warn, "ok");
                const row = (A.state.players || []).find(x => x.id === p.id);
                if (row) Object.assign(row, cur);
                await loadSummary();
                await loadDetail(p.id, true);
                st.tab = "edit";
                renderAll();
              } catch (err) { e.target.disabled = false; toast("保存失敗: " + (err.message || err), "err"); }
            } }, "この内容で保存"),
            h("button", { type: "button", className: "btn btn-ghost", onClick: () => bg.remove() }, "戻る")));
      };
      const history = root.KTTARecordHistory ? root.KTTARecordHistory.create("player", p.id) : null;
      return h("div", { className: "edit-form" },
        h("div", { className: "section-head" }, h("h2", {}, "情報の編集")),
        h("div", { className: "edit-columns" },
          h("div", {},
            h("div", { className: "field-grid" },
              inp("name", "氏名"), inp("furigana", "ふりがな"), inp("team", "所属"),
              h("label", {}, h("span", {}, "性別"), h("select", { "data-k": "gender" }, [["", "未設定"], ["male", "男子"], ["female", "女子"]].map(([v, l]) => h("option", { value: v, selected: f.gender === v ? "" : null }, l)))),
              h("label", {}, h("span", {}, "区分"), h("select", { "data-k": "category" },
                [["general", "一般"], ["elementary", "小学生"], ["junior", "中学生"], ["high", "高校生"], ["student", "学生"]]
                  .concat(["general", "elementary", "junior", "high", "student"].includes(f.category) ? [] : [[f.category, f.category]])
                  .map(([v, l]) => h("option", { value: v, selected: f.category === v ? "" : null }, l))))),
            h("div", { className: "jtta-block" },
              h("h3", {}, "JTTA Park 登録"),
              h("p", { className: "form-note" }, "JTTA Parkで選手の登録を確かめてから入力します。氏名・ふりがなはJTTA Parkの表記が正式です(上の欄を直すか、一括取込で更新します)。IDを入れただけでは確認済みになりません。IDを消すと確認済みも外れます。"),
              h("div", { className: "jtta-fields" },
                viewBox, editBtn,
                editBox)),
            h("div", { className: "form-actions" }, h("button", { type: "button", className: "primary", onClick: save }, "確認して保存"),
              h("button", { type: "button", onClick: () => { st.tab = "records"; renderAll(); } }, "戻る")),
            msg),
          h("div", { className: "edit-history" }, h("h3", {}, "編集の履歴"), h("div", { className: "history-slot" }, history || h("p", { className: "empty" }, "履歴はありません。")))));
    }

    // ── 印刷・PDF(項目選択。JTTAは既定オフ) ──
    function openPrint() {
      const p = (st.cache.get(st.sel) || {}).full; if (!p) return;
      const opts = [["name", "氏名・ふりがな", true], ["team", "所属", true], ["summary", "通算成績", true], ["matches", "試合の一覧", true], ["jtta", "JTTA Park登録(ID・氏名・ふりがな・確認状況)", false]];
      const boxes = opts.map(([k, , on]) => { const c = h("input", { type: "checkbox", "data-f": k }); c.checked = on; return c; });
      const q = h("input", { type: "search", placeholder: "絞り込み(大会名・種目・対戦相手)" });
      const go = (output) => {
        const picked = boxes.filter(c => c.checked).map(c => c.dataset.f);
        const url = "/api/players/" + encodeURIComponent(p.id) + "/match-report?output=" + output + "&fields=" + picked.join(",") + (q.value ? "&q=" + encodeURIComponent(q.value) : "");
        root.open(url, "_blank", "noopener");
      };
      openModal("戦績の印刷・PDF", h("div", { className: "pl-dialog pl-report" },
        h("fieldset", {}, h("legend", {}, "載せる項目"), opts.map(([, l], i) => h("label", {}, boxes[i], l))),
        h("div", {}, h("p", { className: "form-note" }, "JTTA Park登録は、外へ渡す書類には既定で載せません。必要なときだけ選びます。"), q)),
        h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
          h("button", { type: "button", className: "btn", onClick: () => go("print") }, "印刷用に開く"),
          h("button", { type: "button", className: "btn btn-ghost", onClick: () => go("pdf") }, "PDFで保存")));
    }

    // ── JTTA一括紐づけ(オーナー) ──
    function openBulk() {
      const ta = h("textarea", { placeholder: "JTTA Parkの会員一覧CSVを下のボタンで選ぶか、ここへ貼り付け。列名「会員ID・姓・名・姓(カナ)・名(カナ)」を自動で見つけます(状況・請求などその他の列は使いません)。見出しの無い表は 氏名 / ふりがな / 会員ID の3列で貼れます。", rows: "6", "aria-label": "貼り付け欄" });
      const file = h("input", { type: "file", accept: ".csv,.tsv,.txt", "aria-label": "JTTA Parkの会員一覧CSVを選ぶ" });
      // 文字コードはUTF-8(BOM付き可)とShift_JISの両方に対応。Excelの表はそのまま貼り付けるか、CSVで保存して選ぶ。
      file.addEventListener("change", () => { const f = file.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => { ta.value = root.JttaCsv.decode(r.result); }; r.readAsArrayBuffer(f); });
      const mark = h("input", { type: "checkbox" });
      const out = h("div", {});
      const applyBtn = h("button", { type: "button", className: "btn btn-ghost", id: "plBulkApply", disabled: "" }, "この内容で紐づける");
      let rows = [], choices = {};
      const bg = openModal("JTTA Park登録の一括紐づけ", h("div", { className: "pl-dialog pl-bulk" },
        h("p", { className: "form-note" }, "表の氏名・ふりがなはJTTA Parkの正式な表記として扱い、紐づけた選手の氏名・ふりがなをその表記に更新します(変更前後を下の表で確認できます)。すでにそのJTTA IDで紐づいている選手、氏名とふりがなが両方一致する選手は自動で見つけます。氏名だけ・ふりがなだけが一致する候補は、選んだ行だけ更新します。同じ表を何度流しても結果は変わりません。"),
        ta, h("div", { style: { margin: "8px 0" } }, file),
        h("label", { className: "check-row" }, mark, "CSVに載っていた人は確認済にする(JTTA Parkで確認済みの一覧のときだけ。通常は付けず、運営が個別に確認します)"),
        out), h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
        h("button", { type: "button", className: "btn", onClick: preview }, "内容を確認する"), applyBtn), { size: "lg" });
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
            h("table", {}, h("thead", {}, h("tr", {}, ["状態", "JTTAの氏名", "会員ID", "紐づけ先・更新内容"].map(x => h("th", {}, x)))),
              h("tbody", {}, r.rows.map((x, i) => h("tr", {}, h("td", {}, label[x.status] || x.status), h("td", {}, rows[i].name), h("td", {}, rows[i].jtta_id || ""),
                h("td", {}, x.status === "multiple"
                  ? h("select", { "aria-label": rows[i].name + "の紐づけ先", onChange: (e) => { if (e.target.value) choices[i] = e.target.value; else delete choices[i]; } },
                    h("option", { value: "" }, "選ばない(紐づけない)"), (x.candidates || []).map(c => h("option", { value: c.id }, (c.name || "") + "(" + (c.team || "所属なし") + "・No." + (c.player_no || c.id) + ")　" + chg(c.changes))))
                  : x.player ? (x.player.team || "所属なし") + "・No." + (x.player.player_no || x.player.id) + "　" + chg(x.changes) + (x.notes && x.notes.length ? "　" + x.notes.join(" / ") : "") : (x.notes || []).join(" / ")))))));
          applyBtn.disabled = !(r.counts.match || r.counts.multiple);
        } catch (e) { out.replaceChildren(h("p", { className: "edit-message", role: "alert" }, "確認に失敗しました: " + (e.message || e))); }
      }
      async function apply() {
        applyBtn.disabled = true;
        try {
          const r = await api.post("/api/players/jtta/import", { rows, choices, mark_verified: mark.checked });
          if (r.error) throw new Error(r.error);
          toast("紐づけました(更新" + r.applied + "件・氏名/ふりがなの更新" + (r.renamed || 0) + "件・変化なし" + r.unchanged + "件)", "ok");
          bg.remove(); st.cache.clear(); await loadSummary(); renderAll();
        } catch (e) { applyBtn.disabled = false; toast("失敗: " + (e.message || e), "err"); }
      }
    }

    function detailPane() {
      if (!st.sel) return h("section", { className: "detail" }, h("div", { className: "detail-body" }, h("p", { className: "empty" }, "左の名簿から選手を選ぶと、戦績・スタッツ・編集が開きます。")));
      const rec = st.cache.get(st.sel);
      if (!rec) return h("section", { className: "detail" }, h("div", { className: "loading", role: "status" }, "読み込み中…", h("div", {}, h("i"), h("i"), h("i"))));
      const sum = summarize(rec.full.id, rec.matches);
      const tabs = [["records", "過去の戦績"], ["stats", "スタッツ"], ["edit", "編集"]];
      return h("section", { className: "detail", "aria-label": "選手の詳細" },
        nameplate(rec, sum),
        h("div", { className: "detail-body" },
          h("div", { className: "detail-tabs", role: "tablist" }, tabs.map(([k, l]) => h("button", { type: "button", role: "tab", "aria-current": st.tab === k ? "true" : null, onClick: () => { st.tab = k; renderAll(); } }, l)),
            h("button", { type: "button", style: { marginLeft: "auto" }, onClick: openPrint }, "印刷・PDF")),
          st.tab === "records" ? recordsTab(rec, sum) : st.tab === "stats" ? statsTab(rec, sum) : editTab(rec)));
    }

    function renderAll(focusId) {
      const scroller = pageEl.querySelector("#plRoster");
      const top = scroller ? scroller.scrollTop : 0;
      pageEl.classList.toggle("show-roster", !st.mobileDetail);
      const owner = !!(A.session && A.session.owner);
      const rec = st.cache.get(st.sel);
      pageEl.replaceChildren(
        h("div", { className: "toolbar" },
          h("div", { className: "player-actions" },
            h("button", { type: "button", "data-act": "roster", onClick: () => { st.mobileDetail = false; renderAll(); } }, "名簿へ戻る"),
            owner ? h("button", { type: "button", onClick: openBulk }, "JTTA一括紐づけ") : null,
            h("button", { type: "button", onClick: () => A.editPlayer(null) }, "選手を追加")),
          h("span", { className: "muted" }, "JTTA IDは管理画面だけに表示されます。公開画面には出ません。")),
        h("div", { className: "workspace" }, rosterPane(), detailPane()),
        rec && st.mobileDetail ? h("div", { className: "pl-pinned" }, h("span", {}, rec.full.name || "")) : null);
      const s2 = pageEl.querySelector("#plRoster"); if (s2) s2.scrollTop = top;
      if (focusId) {
        const el = pageEl.querySelector("#" + focusId);
        if (el) { el.focus(); const n = el.value.length; try { el.setSelectionRange(n, n); } catch (_) { /* 不要 */ } }
      }
    }

    (async () => { await loadSummary(); renderAll(); })();
    return { refresh: async () => { await loadSummary(); st.cache.clear(); renderAll(); }, select };
  }

  root.KTTAPlayerLedger = { mount, summarize, fiscalYear };
})(typeof window !== "undefined" ? window : globalThis);
