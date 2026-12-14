// 本部・観戦・閲覧で同じ会場配置を使う。呼出や結果の処理は各画面に残す。
(() => {
  "use strict";
  const { h } = TT;
  let selected, expanded = false;

  function elapsed(m, prefix = "経過 ") {
    const stamp = m.called_at || m.started_at;
    if (!stamp || m.is_walkover || m.status !== "on_table") return null;
    // DB の localtime は日本時間。観客の端末が別の時間帯でも起点を変えない。
    const since = stamp.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, "$1T$2+09:00");
    // 翌日以降も呼出中の試合は、台には日付を残し、一覧と詳細で経過を示す。
    if (TT.elapsedMinSince(since) >= 1440) {
      const date = stamp.slice(5, 10).replace("-", "/");
      const label = m.called_at ? "呼出" : "開始";
      if (!prefix) return h("span", { className: "cb-clock cb-date", title: date + " " + label }, date + " " + label);
      prefix = date + " " + label + "から ";
    }
    const text = TT.fmtElapsedClock(since);
    return h("span", { className: "cb-clock", "data-elapsed-since": since,
      "data-elapsed-prefix": prefix, title: m.called_at ? "呼出からの経過時間" : "開始からの経過時間" },
      text ? prefix + text : "");
  }

  function duration(m) {
    if (m.is_walkover || m.status !== "completed" || !(m.duration_sec > 0 && m.duration_sec < 86400)) return null;
    return h("span", { className: "cb-clock", title: "呼出から結果入力までの所要時間" },
      "所要 " + TT.fmtDuration(m.duration_sec));
  }

  function score(t) {
    const live = t.match?.live;
    if (t.is_extra || !live || !(live.s1 || live.s2)) return "";
    return live.s1 + " - " + live.s2;
  }

  function names(m, side) {
    const combined = m["player" + side + "_name"] || "";
    const [first, second] = combined.split(" / ");
    const main = m["player" + side + "_main_name"] || first;
    const partner = m["player" + side + "_partner_name"] || second;
    if (partner || m["player" + side + "_partner_id"]) return [main, partner || "ペア"];
    return [main];
  }

  function focusPanel(t, actions, admin) {
    const m = t.match;
    const points = score(t);
    const side = n => h("div", { className: "cb-side" },
      ...names(m, n).map(name => h("strong", {}, name || "未定")),
      h("span", {}, m["player" + n + "_team"]),
      admin && m["player" + n + "_furigana"] ? h("small", {}, m["player" + n + "_furigana"]) : null);
    const start = String(m.called_at || m.started_at || "").match(/[T ](\d{2}:\d{2})/);
    return h("div", { className: "cb-spot" },
      h("div", { className: "cb-focus" },
        h("div", { className: "cb-focus-top" },
          h("b", { className: "cb-live" }, "LIVE"),
          h("strong", {}, "コート" + t.table_no),
          h("span", {}, [m.event, m.round, t.is_extra && "団体追加"].filter(Boolean).join("　"))),
        h("div", { className: "cb-versus" }, side(1),
          h("div", { className: "cb-center" },
            points ? h("b", {}, points) : null, elapsed(m), !points && !(m.called_at || m.started_at) ? "VS" : null),
          side(2)),
        h("div", { className: "cb-focus-foot" },
          start ? h("span", {}, (m.called_at ? "呼出 " : "開始 ") + start[1]) : null,
          m.referee_name ? h("span", {}, "審判: " + m.referee_name) : null,
          points ? h("span", {}, "セットカウント速報（暫定）") : null,
          admin && m.pending ? h("strong", {}, m.pending.conflict ? "報告不一致" : "承認待ち") : null)),
      h("div", { className: "cb-actions" }, actions(t)));
  }

  function render(s, { assign, open, actions }) {
    const { court_cols: cols, hq_position: hq = "bottom", id } = s.tournament;
    const admin = !!assign;
    const occupied = s.tables.filter(t => t.match);
    const extra = occupied.filter(t => t.is_extra).length;
    // 大会変更・台の再使用時は前の試合を持ち越さない。
    const initial = occupied.find(t => selected?.id === id && selected.no === t.table_no && selected.match === t.match.id)
      || occupied.find(t => !t.is_extra && t.match.id === s.on_table[0]?.id) || occupied[0];
    const grid = h("div", { className: "cb-grid" });
    const detail = h("div", { className: "cb-detail" });
    const list = h("div", { className: "cb-list" });
    const map = h("div", { className: "cb-map" });
    const board = h("div", { className: "cb-board" }, map,
      h("div", { className: "cb-aside" }, detail, list));
    const floor = h("div", { className: "cb-floor cb-hq-" + hq },
      h("div", { className: "cb-hq" }, "本部"), grid);
    floor.style.setProperty("--cb-cols", cols);
    const zoom = h("button", { type: "button", className: "cb-zoom", onClick: () => {
      expanded = !expanded;
      size();
    } });
    function size() {
      floor.classList.toggle("is-expanded", expanded);
      zoom.textContent = expanded ? "全体表示" : "拡大";
    }
    size();
    const count = (label, n) => h("span", {}, label + " ", h("b", {}, n));
    map.append(h("div", { className: "cb-map-title" },
      h("h2", {}, "コート配置"),
      h("div", { className: "cb-counts" }, count("使用中", occupied.length),
        count("空き", s.tables.length - occupied.length), count("全", s.tables.length)),
      cols >= 4 ? zoom : null),
      h("div", { className: "cb-scroll" }, floor));
    if (extra) map.append(h("p", { className: "cb-extra" }, "使用中のうち団体追加 " + extra + "コート"));
    function focus(t, cell) {
      selected = { id, no: t.table_no, match: t.match.id };
      grid.querySelector('[aria-current="true"]')?.removeAttribute("aria-current");
      cell.setAttribute("aria-current", "true");
      detail.replaceChildren(focusPanel(t, actions, admin));
    }

    for (const t of s.tables) {
      const m = t.match;
      const cc = m && Math.max(Number(m.call_count_p1) || 0, Number(m.call_count_p2) || 0);
      const warning = admin && m?.pending ? (m.pending.conflict ? "報告不一致" : "承認待ち")
        : cc ? "再コール " + cc + "回" : "";
      const points = score(t);
      const title = ["コート" + t.table_no, m ? m.event : "空き", m?.round,
        m && m.player1_name + " 対 " + m.player2_name, t.is_extra && "団体追加", warning,
        points && "速報 " + points, m ? (admin ? "コートの操作" : "試合詳細") : admin && "試合を置く"].filter(Boolean).join("　");
      const cell = h(m || admin ? "button" : "div", {
        type: m || admin ? "button" : null, title, "aria-label": m || admin ? title : null, "data-court": t.table_no,
        className: "cb-cell " + (m ? "is-live" : "is-empty") + (warning ? " has-alert" : ""),
        style: { gridRow: String(t.display_row), gridColumn: String(t.display_col) },
        onClick: m ? () => { focus(t, cell); open(t); } : admin ? () => assign(t) : null,
      });
      const number = h("b", { className: "cb-number" }, String(t.table_no).padStart(2, "0"));
      const event = t.is_extra ? "団体追加" : m?.event?.replace("シングルス", "単").replace("ダブルス", "複");
      const inside = h("span", { className: "cb-tile" },
        h("span", { className: "cb-head" }, number,
          h("span", { className: "cb-event" }, m ? (event || "進行中") : "空き")));
      if (m) {
        const short = n => names(m, n).map(name => name.trim().split(/\s/)[0]).join("・");
        inside.append(h("span", { className: "cb-pair" },
          h("span", {}, short(1)), h("span", {}, short(2))));
        if (points) inside.append(h("span", { className: "cb-score", title: "セットカウント速報（暫定）" }, points));
        const time = elapsed(m, "");
        if (time) {
          time.id = "cb-time-" + t.table_no;
          cell.setAttribute("aria-describedby", time.id);
          inside.append(time);
        }
        if (warning) inside.append(h("span", { className: "cb-alert" }, warning));
      } else if (admin) {
        inside.append(h("span", { className: "cb-add" }, "+", h("span", {}, " 試合を置く")));
      }
      cell.append(inside);
      grid.append(cell);
      if (t === initial) focus(t, cell);
    }
    if (!initial) selected = null;
    requestAnimationFrame(TT.startElapsedTicker);
    return { board, list, map };
  }
  // 速報で描画し直した際も、拡大中の位置とキーボード操作中の台を維持する。
  function capture(root) {
    const active = document.activeElement;
    return { left: root.querySelector(".cb-scroll")?.scrollLeft || 0,
      top: root.querySelector(".cb-list")?.scrollTop || 0,
      status: root.querySelector(".cb-list [data-status][aria-pressed=true]")?.dataset.status,
      court: root.contains(active) ? active.dataset.court : null,
      tab: root.contains(active) ? active.dataset.status : null };
  }
  function restore(root, prior) {
    if (prior.left) root.querySelector(".cb-scroll").scrollLeft = prior.left;
    if (prior.top && prior.status === root.querySelector(".cb-list [data-status][aria-pressed=true]")?.dataset.status) {
      root.querySelector(".cb-list").scrollTop = prior.top;
    }
    const selector = prior.court ? '[data-court="' + prior.court + '"]'
      : prior.tab ? '[data-status="' + prior.tab + '"]' : "";
    if (selector) root.querySelector(selector)?.focus({ preventScroll: true });
  }
  TT.courtBoard = { render, elapsed, duration, names, capture, restore };
})();
