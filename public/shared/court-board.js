// 同じ会場レイアウトから運営と観戦の台配置を描画する。向きや表示内容は呼び出し側が指定する。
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

  // 同時に出ている選手同士で姓が重なるときは名まで残す。元の氏名は書き換えない。
  function courtNames(occupied) {
    const family=new Map();
    const parts=name=>name.trim().split(/\s+/);
    for (const {match} of occupied) {
      for (const side of [1,2]) for (const name of names(match,side)) {
        const last=parts(name)[0];
        if (!family.has(last)) family.set(last,new Set());
        family.get(last).add(normalize(name));
      }
    }
    return (m,n,players=names(m,n))=>players.map(name=>{
      const last=parts(name)[0];
      const label=family.get(last)?.size>1 ? parts(name).join("") : last;
      return label || "未定";
    });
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
    const labels = courtNames(occupied);
    const opponent = (m,n,players) => h("span", {className:"cb-opponent"},
      labels(m,n,players).map((label,i)=>{
        // 観戦一覧では名前まで出し、狭い会場図だけ従来の同姓判定を使う。
        const full = !admin && players[i]?.trim();
        const rest = full && full.startsWith(label) ? full.slice(label.length) : "";
        return h("span",{className:"cb-person"},label,rest ? h("span",{className:"cb-given"},rest) : null);
      }));
    const grid = h("div", { className: "cb-grid" });
    const keys = h("div", { className: "cb-keys" });
    const mini = h("div", { className: "cb-minimap", role:"group", "aria-label":"台番号から対戦に移動" },
      h("div", { className:"cb-hq" }, "本部"), keys);
    const detail = h("div", { className: "cb-detail" });
    const list = h("div", { className: "cb-list" });
    const map = h("div", { className: "cb-map" });
    const board = h("div", { className: admin ? "cb-board" : "cb-board cb-viewer" }, map,
      h("div", { className: "cb-aside" }, detail, list));
    const floor = h("div", { className: "cb-floor cb-hq-" + hq },
      h("div", { className: "cb-hq" }, "本部"), grid);
    const stage = h("div", { className:"cb-stage" }, mini, h("div", { className:"cb-scroll" }, floor));
    const zoom = h("button", { type: "button", className: "cb-zoom", onClick: () => {
      expanded = !expanded;
      size();
    } });
    function size() {
      stage.classList.toggle("is-zoom", expanded);
      floor.classList.toggle("is-expanded", expanded);
      zoom.textContent = expanded ? "全体表示" : "拡大";
    }
    size();
    const directions = ["bottom","left","top","right"];
    const hint = h("p", { className:"cb-orientation", role:"status" });
    const rows = s.tournament.court_rows;
    function orient(step) {
      const r = admin ? 0 : (view.rotation + step) % 4;
      if (!admin) view.rotation = r;
      if (step) try { localStorage.setItem("ktta:orientation:"+id,String(r)); } catch {}
      const edge = (Math.max(0,directions.indexOf(hq))+r)%4;
      floor.className = "cb-floor cb-hq-" + directions[edge] + (expanded ? " is-expanded" : "");
      mini.className = "cb-minimap cb-hq-" + directions[edge];
      const count = r%2 ? rows : cols;
      stage.style.setProperty("--cb-cols",count);
      stage.classList.toggle("cb-many",count>11);
      stage.classList.toggle("cb-arena",count>7 && count<=11);
      s.tables.forEach((t,i) => {
        const [x,y] = rotate(t.display_col,t.display_row,cols,rows,r);
        const position={gridColumn:String(x),gridRow:String(y)};
        Object.assign(keys.children[i].style,position);
        // 2列の対戦表示も、回転した会場の左上から行ごとに並べる。
        Object.assign(grid.children[i].style,position);
        grid.children[i].style.setProperty("--cb-order",(y-1)*count+x);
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
      stage);
    if (extra) map.append(h("p", { className: "cb-extra" }, "使用中のうち団体追加 " + extra + "コート"));
    function focus(t, cell) {
      selected = { id, no: t.table_no, match: t.match.id };
      grid.querySelector('[aria-current="true"]')?.removeAttribute("aria-current");
      cell.setAttribute("aria-current", "true");
      highlight(t.table_no);
      detail.replaceChildren(focusPanel(t, actions, admin));
    }

    function highlight(no) {
      keys.querySelector('[aria-current="true"]')?.removeAttribute("aria-current");
      keys.querySelector('[data-key="'+no+'"]')?.setAttribute("aria-current","true");
    }
    const searchIndex = [];
    for (const t of s.tables) {
      const m = t.match;
      const cc = m && Math.max(Number(m.call_count_p1) || 0, Number(m.call_count_p2) || 0);
      const warning = admin && m?.pending ? (m.pending.conflict ? "報告不一致" : "承認待ち")
        : cc ? "再コール " + cc + "回" : "";
      const points = score(t);
      const left = m && names(m,1), right = m && names(m,2);
      const versus = m && left.join("・")+" 対 "+right.join("・");
      const title = ["コート" + t.table_no, m ? m.event : "空き", m?.round,
        versus, t.is_extra && "団体追加", warning,
        points && "速報 " + points, m ? (admin ? "コートの操作" : "試合詳細") : admin && "試合を置く"].filter(Boolean).join("　");
      const event = eventInfo(m?.event);
      // 速報が変わるまで同じ対戦。検索のたびに全員の表記を正規化し直さない。
      searchIndex.push(m ? normalize([...left,...right,m.player1_team,m.player2_team,
        m.event,event.label,event.code].join("|")) : "");
      const cell = h(m || admin ? "button" : "div", {
        type: m || admin ? "button" : null, title, "aria-label": m || admin ? title : null, "data-court": t.table_no,
        className: "cb-cell " + (m ? "is-live " + event.tone : "is-empty") + (warning ? " has-alert" : ""),
        style: { gridRow: String(t.display_row), gridColumn: String(t.display_col) },
        onClick: m ? () => { focus(t, cell); open(t); } : admin ? () => assign(t) : null,
      });
      if (event.team) cell.classList.add("cb-team");
      const number = h("b", { className: "cb-number" }, String(t.table_no).padStart(2, "0"));
      // 小さな台番号は移動専用。意図せず結果入力や呼び出しに入らないようにする。
      const key=h("button", {type:"button",className:"cb-key "+(m?event.tone:"is-empty")+(warning?" has-alert":""),
        "data-key":t.table_no,"data-od":"court-"+t.table_no,
        disabled: !m && !admin,
        "aria-label":t.table_no+"番台　"+(m ? [m.event,versus].join("　")+"に移動" : admin ? "空きに移動" : "空き"),
        onClick:()=>{
          if(m) focus(t,cell);
          else highlight(t.table_no);
          cell.focus({preventScroll:true});
          cell.scrollIntoView({block:"center",inline:"nearest"});
        }
      },number.textContent, m && !admin ? h("span",{className:"cb-code"},t.is_extra ? "追加" : event.code || "試合") : null);
      if (event.team) key.classList.add("cb-team");
      keys.append(key);
      if (!m && !admin) cell.tabIndex=-1;
      const inside = h("span", { className: "cb-tile" },
        h("span", { className: "cb-head" }, number,
          h("span", { className: "cb-event" }, m ? [
            h("span", { className:"cb-long" }, t.is_extra ? "団体追加" : event.short || "進行中"),
            h("span", { className:"cb-medium" }, t.is_extra ? "団体追加" : event.label || "進行中"),
            h("span", { className:"cb-mini" }, t.is_extra ? "追加" : event.code || "試合")
          ] : admin ? "呼出" : "空き")));
      if (m) {
        inside.append(h("span", { className: "cb-pair" },opponent(m,1,left),opponent(m,2,right)));
        if (points) inside.append(h("span", { className: "cb-score", title: "セットカウント速報（暫定）" }, points));
        const time = elapsed(m, "");
        if (time) {
          time.id = "cb-time-" + t.table_no;
          cell.setAttribute("aria-describedby", time.id);
          inside.firstElementChild.append(time);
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
    orient(0);
    if (!admin) map.append(hint);
    function addSearch() {
      const msg = h("small", { role:"status" });
      const input = h("input", { "data-od":"watch", type:"search", "aria-label":"試合中の選手名・所属・種目・台番号で検索",
        placeholder:"選手名・所属・種目・台番号", value:view.q, onInput:() => { view.q = input.value; find(true); } });
      const find = changed => {
        const q = normalize(view.q);
        const no = /^\d+(?:番(?:台)?|台)?$/.test(q) ? parseInt(q,10) : null;
        const hits = [];
        s.tables.forEach((t,i) => {
          const hit = q && (no !== null ? no === t.table_no : searchIndex[i].includes(q));
          grid.children[i].classList.toggle("cb-found",!!hit);
          keys.children[i].classList.toggle("cb-found",!!hit);
          if (hit) hits.push([t, grid.children[i]]);
        });
        msg.textContent = q ? hits.length ? "該当 " + hits.length + "台　" + hits.slice(0,8).map(([t])=> t.table_no+"番台"+(t.match?"":"（空き）")).join("・") : "該当する台がありません" : "";
        if (changed && hits[0]) {
          if(hits[0][0].match) focus(...hits[0]);
          else highlight(hits[0][0].table_no);
          if (expanded) reveal();
        }
        return hits[0]?.[1];
      };
      input.addEventListener("keydown",e=>{
        if(e.key!=="Enter" || e.isComposing || !input.value.trim()) return;
        e.preventDefault();
        const target=find(true);
        target?.focus({preventScroll:true});
        target?.scrollIntoView({block:"center",inline:"nearest"});
      });
      const search=h("div", { className:"cb-find" },input,msg);
      if(admin) map.querySelector(".cb-map-title").after(search);
      else map.prepend(search);
      if (view.q) find(false);
      zoom.addEventListener("click",reveal);
    }
    addSearch();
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
  TT.courtBoard = { render, rotate, elapsed, duration, names, courtNames, eventInfo, eventText, capture, restore };
})();
