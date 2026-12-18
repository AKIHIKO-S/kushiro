// 本部・観戦・閲覧で同じ会場配置を使う。呼出や結果の処理は各画面に残す。
(() => {
  "use strict";
  const { h } = TT;
  let selected, expanded = false, view = {};
  const normalize = text => String(text || "").normalize("NFKC").toLowerCase().replace(/\s/g, "");
  // 台番号と選手はサーバーのまま。表示座標と本部の方角だけを観客ごとに回す。
  function rotate(x,y,cols,rows,r) {
    return [[x,y],[rows+1-y,x],[cols+1-x,rows+1-y],[y,cols+1-x]][r];
  }

  // 受付や印刷と同じ種目名判定を使う。選手名や所属から区分を推測しない。
  function eventInfo(name) {
    const raw = String(name || "").normalize("NFKC").trim();
    const abbr = /^(MD|MS|WD|WS|XD)(?:$|[\s(])/i.exec(raw)?.[1].toUpperCase();
    const group = globalThis.KTTAEventGender?.of(raw.replace(/\bwomen['’]?s\b/gi,"女子")) ||
      ({M:"male",W:"female",X:"mixed"})[abbr?.[0]] || "";
    const team = /団体|チーム/.test(raw);
    const pair = !team && (/ダブルス|複|doubles/i.test(raw) || abbr?.endsWith("D") === true);
    const kind = team ? "団" : pair ? "複" : /シングルス|単|singles/i.test(raw) || abbr?.endsWith("S") ? "単" : "";
    const prefix = {male:"男子",female:"女子",mixed:"混合"}[group] || "";
    const short = raw.replace(/シングルス/g,"単").replace(/ダブルス/g,"複");
    const label = kind && prefix ? prefix + kind : short;
    const code = kind && prefix ? prefix[0] + kind : short.slice(0,2);
    return { group, team, pair, tone: "cb-" + (group || "neutral") + (pair ? " cb-double" : ""), short, label, code };
  }
  function eventText(name, text) {
    return h("span", { className:"cb-discipline " + eventInfo(name).tone }, text ?? name);
  }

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
          eventText(m.event), h("span", {}, [m.round, t.is_extra && "団体追加"].filter(Boolean).join("　"))),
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
    if (view.id !== id) {
      view = { id, q:"", rotation:0 };
      try { view.rotation = Number(localStorage.getItem("ktta:orientation:"+id)) & 3; } catch {}
    }
    const occupied = s.tables.filter(t => t.match);
    const extra = occupied.filter(t => t.is_extra).length;
    // 大会変更・台の再使用時は前の試合を持ち越さない。
    const initial = occupied.find(t => selected?.id === id && selected.no === t.table_no && selected.match === t.match.id)
      || occupied.find(t => !t.is_extra && t.match.id === s.on_table[0]?.id) || occupied[0];
    const grid = h("div", { className: "cb-grid" });
    const detail = h("div", { className: "cb-detail" });
    const list = h("div", { className: "cb-list" });
    const map = h("div", { className: "cb-map" });
    const board = h("div", { className: admin ? "cb-board" : "cb-board cb-viewer" }, map,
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
    const directions = ["bottom","left","top","right"];
    const hint = h("p", { className:"cb-orientation", role:"status" });
    const rows = s.tournament.court_rows;
    function orient(step) {
      const r = view.rotation = (view.rotation + step) % 4;
      if (step) try { localStorage.setItem("ktta:orientation:"+id,String(r)); } catch {}
      const edge = (Math.max(0,directions.indexOf(hq))+r)%4;
      floor.className = "cb-floor cb-hq-" + directions[edge] + (expanded ? " is-expanded" : "");
      floor.style.setProperty("--cb-cols", r%2 ? rows : cols);
      s.tables.forEach((t,i) => {
        const [x,y] = rotate(t.display_col,t.display_row,cols,rows,r);
        Object.assign(grid.children[i].style, { gridColumn:String(x), gridRow:String(y) });
      });
      hint.textContent = "本部は" + ["手前","左側","奥","右側"][edge] + "　" + occupied.length + "台使用中 ／ 全" + s.tables.length + "台";
      if (step) reveal();
    }
    const turn = (step,label) => h("button", { type:"button", className:"cb-zoom", onClick:()=>orient(step) },label);
    const count = (label, n) => h("span", {}, label + " ", h("b", {}, n));
    map.append(h("div", { className: "cb-map-title" },
      h("h2", {}, "台配置"),
      h("div", { className: "cb-counts" }, count("使用中", occupied.length),
        count("空き", s.tables.length - occupied.length), count("全", s.tables.length)),
      admin ? null : turn(1,"90° 回転"), admin ? null : turn(2,"反対側"), zoom),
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
      const event = eventInfo(m?.event);
      const cell = h(m || admin ? "button" : "div", {
        type: m || admin ? "button" : null, title, "aria-label": m || admin ? title : null, "data-court": t.table_no,
        className: "cb-cell " + (m ? "is-live " + event.tone : "is-empty") + (warning ? " has-alert" : ""),
        style: { gridRow: String(t.display_row), gridColumn: String(t.display_col) },
        onClick: m ? () => { focus(t, cell); open(t); } : admin ? () => assign(t) : null,
      });
      const number = h("b", { className: "cb-number" }, String(t.table_no).padStart(2, "0"));
      const inside = h("span", { className: "cb-tile" },
        h("span", { className: "cb-head" }, number,
          h("span", { className: "cb-event" }, m ? [
            h("span", { className:"cb-long" }, t.is_extra ? "団体追加" : event.short || "進行中"),
            h("span", { className:"cb-medium" }, t.is_extra ? "団体追加" : event.label || "進行中"),
            h("span", { className:"cb-mini" }, t.is_extra ? "追加" : event.code || "試合")
          ] : admin ? "呼出" : "空き")));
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
    function reveal() {
      const cell = grid.querySelector('[aria-current="true"]'), scroll = floor.parentElement;
      if (!cell || !scroll) return;
      const box = cell.getBoundingClientRect(), outer = scroll.getBoundingClientRect();
      scroll.scrollLeft += box.left - outer.left + (box.width - outer.width)/2;
    }
    if (!admin) {
      orient(0);
      map.append(hint);
      const msg = h("small", { role:"status" });
      const input = h("input", { "data-od":"watch", type:"search", "aria-label":"試合中の選手名・所属・台番号で検索",
        placeholder:"選手名・所属・台番号を検索", value:view.q, onInput:() => { view.q = input.value; find(true); } });
      const find = changed => {
        const q = normalize(view.q);
        const hits = [];
        s.tables.forEach((t,i) => {
          const m = t.match;
          const hit = q && (/^\d+(?:番?台)?$/.test(q) ? parseInt(q) === t.table_no :
            m && normalize([...names(m,1),...names(m,2),m.player1_team,m.player2_team,m.event].join(" ")).includes(q));
          grid.children[i].classList.toggle("cb-found",!!hit);
          if (hit) hits.push([t, grid.children[i]]);
        });
        msg.textContent = q ? hits.length ? "該当 " + hits.length + "台　" + hits.slice(0,8).map(([t])=> t.table_no+"番台"+(t.match?"":"（空き）")).join("・") : "該当する台がありません" : "";
        if (changed && hits[0]?.[0].match) { focus(...hits[0]); reveal(); }
      };
      map.prepend(h("div", { className:"cb-find" },input,msg));
      find(false);
      zoom.addEventListener("click",reveal);
    }
    requestAnimationFrame(TT.startElapsedTicker);
    return { board, list, map };
  }
  // 速報で描画し直した際も、拡大中の位置とキーボード操作中の台を維持する。
  function capture(root) {
    const active = document.activeElement;
    return { action: root.contains(active) && active.dataset.od, caret:active.selectionStart,
      queue:root.querySelector(".od-rows")?.scrollTop, live:root.querySelector(".od-live")?.scrollTop,
      left: root.querySelector(".cb-scroll")?.scrollLeft || 0,
      top: root.querySelector(".cb-list")?.scrollTop || 0,
      status: root.querySelector(".cb-list [data-status][aria-pressed=true]")?.dataset.status,
      court: root.contains(active) ? active.dataset.court : null,
      tab: root.contains(active) ? active.dataset.status : null };
  }
  function restore(root, prior) {
    for (const [key,css] of [["left",".cb-scroll"],["queue",".od-rows"],["live",".od-live"]]) {
      const box = root.querySelector(css);
      if (box && prior[key]) box[key === "left" ? "scrollLeft" : "scrollTop"] = prior[key];
    }
    if (prior.action) {
      const target = root.querySelector('[data-od="'+CSS.escape(prior.action)+'"]');
      target?.focus({ preventScroll:true });
      if (prior.caret != null) target?.setSelectionRange?.(prior.caret, prior.caret);
    }
    if (prior.top && root.querySelector(".cb-list") && prior.status === root.querySelector(".cb-list [data-status][aria-pressed=true]")?.dataset.status) {
      root.querySelector(".cb-list").scrollTop = prior.top;
    }
    const selector = prior.court ? '[data-court="' + prior.court + '"]'
      : prior.tab ? '[data-status="' + prior.tab + '"]' : "";
    if (selector) root.querySelector(selector)?.focus({ preventScroll: true });
  }
  TT.courtBoard = { render, rotate, elapsed, duration, names, eventInfo, eventText, capture, restore };
})();
