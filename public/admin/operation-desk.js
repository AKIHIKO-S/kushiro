// 同じサーバーの進行表を、台・呼出順・選手・原本照合の4通りで見る。端末で持つのは表示条件だけ。
(() => {
  "use strict";
  const { h } = TT;
  const { eventText } = TT.courtBoard;
  const tone = event => TT.courtBoard.eventInfo(event).tone;
  const el = (cls, ...children) => h("div", { className: "od-" + cls }, children);
  const btn = (text, run, attrs = {}) => h("button", { type: "button", onClick: run, ...attrs }, text);
  const short = text => text.replace(/シングルス/g, "単").replace(/ダブルス/g, "複");
  const norm = text => text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  const pair = m => [m.player1_name, m.player2_name].join(" 対 ");
  const category = name => {
    const { group, team, pair } = TT.courtBoard.eventInfo(name);
    if (team) return 3;
    return group === "mixed" ? 0 : pair ? 1 : 2;
  };
  const state = { on_table: "試合中", waiting: "相手待ち", completed: "終了", pending: "呼出前" };
  let prefs = {};
  function build(s, base, handlers) {
    const { board, map, list } = base;
    const { id, name } = s.tournament;
    if (prefs.id !== id) prefs = { id, tab: 0, q: ["","",""], filter: [0,0,0], limit: [36,36,36], table: 0, reason: "" };
    const ui = prefs, matches = s.callable;
    const busy = s.tables.filter(t => t.match).length;
    const free = s.tables.filter(t => !t.match).map(t => t.table_no).sort((a,b) => a-b);
    if (!free.includes(ui.table)) ui.table = 0;
    const ready = matches.filter(m => !m.is_blocked).length;
    const byId = new Map(matches.map(m => [m.id,m]));
    const live = new Map(s.on_table.map(m => [m.id,m]));
    const stats = el("events");
    for (const [event,x] of Object.entries(s.event_stats)) {
      const active = s.on_table.filter(m => m.event === event);
      const stage = active.sort((a,b) => b.bracket_round - a.bracket_round)[0]?.round;
      const held = matches.filter(m => m.event === event && m.is_blocked).length;
      stats.append(el("event "+tone(event), eventText(event, short(event)), h("small", {}, stage || (x.total === x.completed ? "終了" : "未開始")),
        h("span", {}, active.length + "台", held ? h("strong", { className: "od-amber" }, " 待" + held) : null)));
    }
    const standby = s.referee_standby || [];
    const dutyRow = d => el("duty", h("b",{},d.table+"番台"),
      h("span",{},d.candidates.map(p=>p.name).join("・"),
        h("small",{},d.candidates.length===2 ? "2人とも次戦終了まで呼出不可" : "次戦終了まで呼出不可")),
      btn("待機を解除",async e=>{
        const modal=e.currentTarget.closest(".modal-bg");
        if (await handlers.standby(d)) modal?.remove();
      }));
    const waiting = standby.length && handlers.standby ? el("duties",
      el("head",h("h2",{},"審判待機"),standby.length+"台"),standby.map(dutyRow)) : null;
    map.append(stats, board.querySelector(".cb-detail"));
    if (waiting) map.append(waiting);
    function manage() {
      const lines=[...s.on_table].sort((a,b)=>a.table_no-b.table_no);
      const freeRefs=lines.filter(m=>!m.referee_name && m.referee_required!==0);
      const body=el("duties",standby.length ? el("head",h("h2",{},"次の試合を待機中"),standby.length+"台") : null,
        standby.map(dutyRow),
        el("head",h("h2",{},"試合中の審判"),"未指定 "+freeRefs.length+"台"),
        lines.map(m=>el("duty",h("b",{},m.table_no+"番台"),
          h("span",{},m.referee_name || (m.referee_required===0?"不要":"未指定"),h("small",{},m.event+"　"+m.round)),
          m.referee_source_id ? h("small",{},"終了まで担当") : btn(m.referee_name?"交代":"指定",()=>{modal.remove();handlers.referee(m);}))));
      const modal=TT.openModal("審判管理",body,null,{trapFocus:true});
    }
    const panel = el("content"), switcher = el("tabs");
    const controls = el("controls", TT.matchPaper?.shortcut(id), handlers.referee ? btn("審判管理",manage) : null, btn("同期を確認", handlers.refresh), btn("端末を接続", handlers.connect));
    board.classList.add("od-desk");
    board.replaceChildren(el("top", el("name", h("strong", {}, name),
      h("small", { className: "od-link", role: "status" }, handlers.connection())), controls, switcher), panel);
    const choices = (labels, current, choose, type) => el("switch", labels.map((label,i) => btn(label, () => choose(i), {
      "aria-pressed": String(i === current), "data-od": type + i
    })));
    const capacity = () => h("span", {}, "使用中 " + busy + "　空き " + free.length + "　全 " + s.tables.length + "台");
    function button(m) {
      if (m.is_blocked) return btn(ui.reason === m.id ? "閉じる" : "理由", () => {
        ui.reason = ui.reason === m.id ? "" : m.id;
        refreshRows();
      }, { className: "od-why", "aria-expanded": String(ui.reason === m.id), "aria-label": pair(m) + "の待ち理由", "data-od": "m"+m.id });
      return btn(free.length ? "呼出" : "満台", () => handlers.call(m, ui.tab === 1 ? (ui.table || free[0]) : 0),
        { className: "od-go", disabled: !free.length, "aria-label": pair(m) + "を呼出", "data-od": "m"+m.id });
    }
    function reasons(m) {
      if (!m?.is_blocked || ui.reason !== m.id) return null;
      const overridable = m.blocks.every(b => b.type === "priority");
      return el("reasons", m.blocks.map(b => el("item", b.player_name + "　" + b.label,
        live.has(b.locked_by_match) ? btn("台を確認", () => handlers.open(live.get(b.locked_by_match))) :
          handlers.referee && b.type==="referee" ? btn("審判管理",manage) : null)),
        overridable ? btn("優先順を変更して呼ぶ", () => handlers.call(m,ui.table)) : "試合・審判の終了後に呼び出せます。");
    }
    function callRow(m) {
      const b = m.blocks?.[0];
      return el("line " + tone(m.event) + (b ? " od-wait" : ""), el("match",
        h("small", {}, eventText(m.event), "　", m.round), h("strong", {}, pair(m)),
        ui.tab === 1 ? h("small", {}, [m.player1_team,m.player2_team].filter(Boolean).join("　／　")) : null),
        b ? el("amber", h("b", {}, b.player_name + (m.blocks.length > 1 ? " ほか" : "")), h("small", {}, short(b.label)))
          : el("ok","呼出可"), button(m), reasons(m));
    }
    function playerRow(row) {
      const groups = [[],[],[],[]];
      for (const [ev,item] of row.events) {
        const idx = category(ev);
        const stage = (item.table && item.status === "on_table" ? item.table + "番台・" : "") + state[item.status];
        groups[idx].push(el("stage "+tone(ev), eventText(ev,short(ev)), " ", item.round,
          h("small", { className: item.status === "on_table" ? "od-ok" : "" }, stage)));
      }
      const m = row.next, b = m?.blocks?.[0];
      const current = row.active;
      return el("person", el("who", h("strong", {}, row.p.name), h("small", {}, row.p.team || "所属未登録"),
          !row.p.linked ? h("small", { className:"od-amber" }, "ID未照合") : null),
        groups.slice(0,3).map(g => el("cell", g.length ? g : "—")),
        el("now", groups[3], row.p.referee ? el("amber",row.p.referee.table+"番台　"+(row.p.referee.waiting?"審判待機":"審判中")) : b ? el("amber", eventText(m.event,short(m.event)), " 待ち", h("small", {}, b.player_name + " " + short(b.label)))
          : current ? current.table_no + "番台 試合中" : m ? [eventText(m.event,short(m.event)), " 呼出可"] : null),
        row.p.referee && handlers.referee ? btn("審判管理",manage) : m ? button(m) : current ? btn("台を確認", () => handlers.open(current)) : null, reasons(m));
    }
    let refreshRows;
    function queue() {
      const t = ui.tab, tracking = t === 2;
      const rows = tracking ? (s.player_progress || []).map(p => {
        const events = Object.entries(p.events);
        const calls = events.map(([,e]) => byId.get(e.match)).filter(Boolean);
        const active = events.map(([,e]) => live.get(e.match)).find(Boolean);
        const next = calls.find(m => !m.is_blocked) || calls[0];
        return { p, events, active, next, text: norm([p.name,p.team,...events.map(([k])=>k)].join(" ")),
          rank: active ? 0 : next?.is_blocked ? 1 : next ? 2 : 3 };
      }).sort((a,b) => a.rank - b.rank) : matches.map(m => ({ m, text: norm([m.event, m.round, pair(m), m.player1_team,
        m.player2_team,m.player1_furigana,m.player2_furigana,m.player1_partner_name,m.player2_partner_name].join(" ")) }));
      const target = el("rows"), count = h("span", { "aria-live":"polite" });
      const input = h("input", { type:"search", value:ui.q[t], placeholder:"選手名・所属・種目", "aria-label":"選手名・所属・種目を検索",
        "data-od":"query", onInput: () => { ui.q[t] = input.value; ui.limit[t] = 36; target.scrollTop = 0; refreshRows(); } });
      const filters = choices(tracking ? ["全員","掛け持ち","呼出待ち","審判"] : ["全件","呼出可","待ち"], ui.filter[t], i => {
        ui.filter[t] = i; ui.limit[t] = 36; draw("f"+i);
      }, "f");
      refreshRows = () => {
        const active = document.activeElement?.dataset.od;
        const q = norm(ui.q[t]), filter = ui.filter[t];
        const filtered = rows.filter(x => x.text.includes(q) && (!filter || (tracking ?
          filter === 1 ? x.events.length > 1 : filter === 3 ? !!x.p.referee : x.next?.is_blocked : x.m.is_blocked === (filter === 2))));
        count.textContent = filtered.length + (tracking ? "人" : "試合");
        const children = filtered.slice(0, ui.limit[t]).map(x => tracking ? playerRow(x) : callRow(x.m));
        if (!children.length) children.push(el("empty", rows.length ? "条件に合う項目がありません" : tracking ? "出場枠はまだありません" : "呼出前の対戦はありません"));
        if (filtered.length > ui.limit[t]) children.push(btn("次の36件を表示", () => { ui.limit[t] += 36; refreshRows(); }));
        target.replaceChildren(...children);
        if (active && active !== "query") target.querySelector('[data-od="'+CSS.escape(active)+'"]')?.focus({ preventScroll:true });
      };
      refreshRows();
      return el("queue", el("head", h("h2", {}, tracking ? "選手の進行状況" : t ? "対戦の呼び出し" : "次の呼び出し"), count,
        tracking ? capacity() : h("span", {}, "呼出可 " + ready + "　待ち " + (matches.length-ready))),
        el("filter", input, filters), tracking ? el("columns", ["選手・所属","混合ダブルス","男女ダブルス","シングルス","現在の状況","操作"].map(x => h("b",{},x))) : null, target);
    }
    function sequence() {
      const shortcuts = free.map(n => btn(n + "台", () => { ui.table = n; draw("t"+n); },
        { "aria-pressed": String(n === (ui.table || free[0])), "data-od":"t"+n }));
      const playing = [...s.on_table].sort((a,b) => (a.called_at || a.started_at).localeCompare(b.called_at || b.started_at));
      return el("b", el("sequence", el("head", h("h2", {}, "呼出先"), capacity()),
        el("free", shortcuts.length ? shortcuts : "空き台なし"), queue()),
        el("live", el("head", h("h2", {}, "試合中"), "呼出から長い順"),
          playing.map(m => btn([h("b",{},m.table_no+"台"), el("match",h("small",{},eventText(m.event),"　",m.round),pair(m), h("small",{},"審判　"+(m.referee_name || (m.referee_required===0?"不要":"未指定")))), TT.courtBoard.elapsed(m,"")],
            () => handlers.open(m), {className:"od-running "+tone(m.event)}))));
    }
    function draw(focus) {
      switcher.replaceChildren(choices(["A 台配置","B 呼出順","C 選手別",...(TT.matchPaper ? ["D 原本照合"] : [])],ui.tab, i => {
        ui.tab = i; ui.reason = ""; draw("v"+i);
      }, "v"));
      panel.replaceChildren(ui.tab === 0 ? el("a",map,queue()) : ui.tab === 1 ? sequence() : ui.tab===3 ? TT.matchPaper.ledger(s,handlers) : queue());
      if (focus) board.querySelector('[data-od="'+focus+'"]')?.focus({ preventScroll:true });
    }
    draw();
    list.classList.add("od-more");
    return base;
  }
  TT.operationDesk = { build };
})();
