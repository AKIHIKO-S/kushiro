// 組合せを取り込む前の確認(管理画面)。組合せの取り込みは、どの画面からも BracketImport.run を通す。
// 申込のある大会では、書き込む前に「組合せの人 ↔ 申込」を種目ごとに見せ、1つに決められない人は運営に選んでもらう。
// 照合と取り込みの決まりはサーバー(db.js の planBracketImport / importBracket)にある。ここは見せて、選んだ対応を送るだけ。
// 言葉の使い分け: 「組合せ」=取り込むファイルの中身 / 「表」=取り込んだあとのトーナメント表
(function (root) {
  "use strict";
  const T = root.TT, h = T.h;
  const UNIT = { single: "人", pair: "組", team: "チーム" };
  const NO_ENTRY = "-";   // 「申込のない人として載せる」を選んだ印
  let ids = 0;

  // 団体は所属の欄にもチーム名が入っているので、同じ言葉は2度書かない
  const named = (x) => x.label + (x.team && x.team !== x.label ? "（" + x.team + "）" : "");
  // 申込の人の書き方。同じ氏名の申込を見分けられるよう、所属から分からない申込団体・承認待ち・相方未定を添える
  const applicant = (e) => [named(e), e.org && !e.team.split(" / ").some(t => t.startsWith(e.org)) && "申込団体 " + e.org,
    e.status === "pending" && "承認待ち", e.alone && "相方未定"].filter(Boolean).join("、");
  const plain = (s) => String(s || "").normalize("NFKC").replace(/\s+/g, "");
  const sum = (list) => list.reduce((a, b) => a + b, 0);

  // 1種目ぶんの一覧。onChange は選び直すたびに呼ぶ。
  // 戻り値 { el, waiting(): まだ選んでいない欄, answer(): サーバーへ送る対応, none(): 申込のない人の数, absent(): 組合せにない申込の数 }
  function eventSection(ev, onChange) {
    const n = UNIT[ev.kind] || "人";
    const el = h("section", { className: "bi-event" }, h("h3", {}, ev.event || "(種目名なし)"));
    if (ev.error) {
      el.append(h("p", { className: "bi-warn" }, h("b", {}, "この種目は取り込みません。"),
        ev.needs_force ? "結果を入力した試合が" + ev.played_count + "件あります。" : ev.error));
      return { el, waiting: () => [], answer: () => ({ event: ev.event }), none: () => 0, absent: () => 0 };
    }
    el.append(h("p", { className: "bi-sub" }, "組合せ " + ev.total + n + "、申込 " + ev.applicants + n + "、現在の対戦表 " + (ev.existing_matches || 0) + "試合"));
    if (ev.draw) el.append(h("p", { className: "bi-sub" }, "原本 " + ev.draw.entries + "枠、途中から登場 " + ev.draw.later + "枠、決勝まで " + ev.draw.matches + "試合。別に読み取った原本と一致。取込後に「D 原本照合」で固定してください。"));
    if (ev.entry_events) {
      el.append(h("p", { className: "bi-warn" }, h("b", {}, "この種目名の申込はありません。"), "申込があるのは「" + ev.entry_events.join("」「")
        + "」です。種目名が申込と違うと、申込とは別の種目になります。"));
    }

    const pick = new Map();   // 組合せの番号 → 出場者ID か NO_ENTRY。まだ選んでいない人は入れない
    const fields = [];
    const usable = (o) => o.candidates.filter(c => !c.blocked);
    const chosen = () => [...pick].filter(([, id]) => id !== NO_ENTRY);
    // 書き方がまったく同じ申込が2件以上あるときは、申込の日時で見分けられるようにする
    const same = new Map();
    ev.not_in_table.forEach(e => same.set(applicant(e), (same.get(applicant(e)) || 0) + 1));
    const entry = (e) => applicant(e) + (same.get(applicant(e)) > 1 && e.received_at ? "、" + e.received_at.slice(5, 16).replace("-", "/") + " の申込" : "");

    const field = (o) => {
      const options = [], like = usable(o), why = "bi-why-" + (++ids);
      const option = (e, note, blocked) => {
        const op = h("option", { value: e.entrant_id }, [entry(e), note].filter(Boolean).join("、"));
        options.push({ el: op, id: e.entrant_id, blocked: !!blocked });
        return op;
      };
      const notes = [o.cancelled.length ? "同じ名前の申込がありますが、取り消されています" : "",
        like.length ? o.why + (like.length === 1 ? "。申込では " + named(like[0]) : "") : "",
        ...o.candidates.filter(c => c.blocked).map(c => "「" + named(c) + "」は相方のいない申込(ペア希望)です。申込に相方を入れてから取り込むと結びつきます"),
        ...o.notes].filter(Boolean);
      const rest = ev.not_in_table.filter(e => !o.candidates.some(c => c.entrant_id === e.entrant_id));
      const select = h("select", { className: "bi-select", "aria-label": named(o) + " の申込", "aria-describedby": notes.length ? why : null },
        like.length ? h("option", { value: "" }, "選んでください") : null,
        h("option", { value: NO_ENTRY }, "申込のない" + n + "として載せる"),
        o.candidates.length ? h("optgroup", { label: "似ている申込" }, ...o.candidates.map(c => option(c, c.why === o.why ? "" : c.why, c.blocked))) : null,
        rest.length ? h("optgroup", { label: "ほかの、組合せにない申込" }, ...rest.map(e => option(e, "", e.alone))) : null);
      select.addEventListener("change", () => {
        if (select.value) pick.set(o.u, select.value); else pick.delete(o.u);
        sync();
      });
      if (!like.length) pick.set(o.u, NO_ENTRY);
      fields.push({ u: o.u, o, select, options });
      return h("li", {}, h("div", {}, h("b", {}, o.label), named(o).slice(o.label.length),
        h("div", { className: "bi-why", id: why }, ...notes.map(x => h("div", {}, x)))), select);
    };

    // 氏名が同じで所属だけが違う人は、まとめて選べる。同じ申込を2人で取り合うときは、1人ずつ選んでもらう
    const easy = () => {
      const used = new Set(chosen().map(([, id]) => id)), hits = new Map();
      fields.filter(f => !pick.has(f.u)).forEach(f => {
        const c = usable(f.o).filter(x => x.team_only && !used.has(x.entrant_id));
        if (c.length === 1) hits.set(f.u, c[0].entrant_id);
      });
      const ids = [...hits.values()];
      return [...hits].filter(([, id]) => ids.indexOf(id) === ids.lastIndexOf(id));
    };
    const bulk = h("button", { type: "button", className: "btn btn-ghost" });
    bulk.addEventListener("click", () => {
      easy().forEach(([u, id]) => pick.set(u, id));
      sync();
      (out.waiting()[0] || fields[0].select).focus();   // ボタンは消えるので、次に選ぶ欄へ移す
    });

    const ask = ev.open.filter(o => usable(o).length), lost = ev.open.filter(o => !usable(o).length);
    if (ask.length) {
      el.append(h("h4", {}, "どの申込か、選んでください（" + ask.length + n + "）"),
        h("p", { className: "bi-sub" }, "同じ" + n + "のときだけ申込を選びます。選ぶと、申込に書かれた名前と所属で表に載ります。"),
        bulk, h("ul", { className: "bi-ask" }, ...ask.map(field)));
    }
    if (lost.length) {
      el.append(h("h4", {}, "申込が見つからない" + n + "（" + lost.length + n + "）"),
        h("p", { className: "bi-sub" }, "このまま取り込むと、申込のない" + n + "として表に載ります。"),
        h("ul", { className: "bi-ask" }, ...lost.map(field)));
    }

    const absentHead = h("h4", {}), absentRows = ev.not_in_table.map(e => ({ id: e.entrant_id, li: h("li", {}, entry(e)) }));
    const absent = h("div", {}, absentHead,
      h("p", { className: "bi-sub" }, "表には載りません。申込と参加料はそのまま残ります。出ない" + n + "は、取り込む前に「申込集計」モードで取り消してください。"
        + (ask.length ? "上で申込を選ぶと、ここから外れます。" : "")),
      h("ul", { className: "bi-names" }, ...absentRows.map(x => x.li)));
    if (absentRows.length) el.append(absent);

    if (ev.linked.length) {
      const rows = ev.linked.map(x => ({ x, other: plain(x.label) !== plain(x.entry.label) || (ev.kind !== "team" && plain(x.team) !== plain(x.entry.team)) }));
      const differ = rows.filter(r => r.other).length, noted = rows.some(r => r.x.notes.length);
      rows.sort((a, b) => b.x.notes.length - a.x.notes.length || b.other - a.other);
      const all = ev.linked.length === ev.total && !ev.not_in_table.length;
      el.append(h("details", { className: "bi-linked ed-fold", open: noted ? "" : null },
        h("summary", {}, (all ? "全員の申込が見つかりました（" : "申込が見つかった" + n + "（") + ev.linked.length + n
          + (differ ? "、うち書き方の違う" + n + " " + differ + n : "") + "）"),
        h("p", { className: "bi-sub" }, "表には、申込に書かれた名前と所属で載ります。"),
        h("ul", { className: "bi-names" }, ...rows.map(({ x, other }) => h("li", {}, applicant(x.entry),
          other ? h("div", { className: "bi-sub" }, "組合せでは " + named(x)) : null,
          ...x.notes.map(note => h("div", { className: "bi-why" }, note)))))));
    }

    // 選んだ申込はほかの人から選べなくし、「組合せにない申込」からも外す
    const sync = (first) => {
      const by = new Map(chosen().map(([u, id]) => [id, u]));
      fields.forEach(f => {
        f.select.value = pick.get(f.u) || "";
        if (pick.has(f.u)) f.select.removeAttribute("aria-invalid");
        f.options.forEach(op => { op.el.disabled = op.blocked || (by.has(op.id) && by.get(op.id) !== f.u); });
      });
      const k = easy().length;
      bulk.textContent = "氏名が同じ" + n + "をまとめて選ぶ（" + k + n + "）";
      bulk.hidden = k < 2;
      absentRows.forEach(x => { x.li.hidden = by.has(x.id); });
      absentHead.textContent = "組合せにない申込（" + out.absent() + n + "）";
      absent.hidden = !out.absent();
      if (!first) onChange();
    };
    const out = {
      el,
      waiting: () => fields.filter(f => !pick.has(f.u)).map(f => f.select),
      answer: () => ({ event: ev.event, key: ev.key, links: Object.fromEntries(chosen()) }),
      none: () => ev.total - ev.linked.length - chosen().length,
      absent: () => ev.not_in_table.length - chosen().length,
    };
    sync(true);
    return out;
  }

  // 照合の前に取り込むと、その人の試合の結果が戦績に入らない。取り込んでから気づくとやり直しになるので、選び始める前に知らせる
  function unsetNote(events) {
    const n = sum(events.filter(ev => !ev.error).map(ev => ev.linked.filter(x => x.entry.unset).length + ev.not_in_table.filter(e => e.unset).length));
    return n ? h("p", { className: "bi-warn" }, h("b", {}, "選手DBとの照合がまだの申込が" + n + "件あります。"),
      "その人の試合の結果は、選手の戦績に入りません。入れるときは、「申込集計」モードの「選手DBと照合・連携」を先に済ませてください。") : "";
  }

  // 一覧を開き、運営が「この内容で取り込む」を押したら send(対応) を呼ぶ。やめたときは null
  function review(events, replace, send) {
    return new Promise((resolve) => {
      let bg, sections = [], busy = false, touched = false;
      const before = root.document.activeElement;
      const unit = new Set(events.map(e => e.kind).filter(Boolean)).size === 1 ? UNIT[events.find(e => e.kind).kind] || "件" : "件";
      const body = h("div", { className: "bi" }), status = h("p", { className: "bi-status", role: "status" });
      const leave = () => {
        if (busy || (touched && !root.confirm("選んだ内容は残りません。取り込みをやめますか？"))) return false;
        resolve(null);
        return true;
      };
      const close = () => { bg.remove(); if (before && before.isConnected) before.focus(); };
      const show = () => {
        const left = sum(sections.map(s => s.waiting().length)), none = sum(sections.map(s => s.none())), absent = sum(sections.map(s => s.absent()));
        status.textContent = left ? "あと" + left + unit + "、どの申込か選んでください。"
          : "申込のない" + (unit === "件" ? "出場者" : unit) + " " + none + unit + "、組合せにない申込 " + absent + unit;
      };
      const draw = (list, message) => {
        touched = false;
        sections = list.map(ev => eventSection(ev, () => { touched = true; show(); }));
        T.clear(body);
        if (message) body.append(h("p", { className: "bi-warn", role: "alert" }, h("b", {}, message)));
        body.append(h("p", {}, replace ? "取り込むと、今ある同じ種目のトーナメント表は消えて、この組合せに入れ替わります。" : "今あるトーナメント表は残したまま、この組合せを足します。",
          h("b", {}, "申込は消えません。"), "氏名、所属、参加料、連絡先も申込のままです。",
          "取り込んだあとは、その種目の申込の変更や取り消しができなくなります。"), unsetNote(list), ...sections.map(s => s.el));
        show();
        if (list.every(e => e.error)) { go.disabled = true; status.textContent = "取り込める種目がありません。"; }
      };
      const go = h("button", { type: "button", className: "btn" }, "この内容で取り込む");
      go.addEventListener("click", async () => {
        const waiting = sections.flatMap(s => s.waiting());
        if (waiting.length) {
          waiting.forEach(x => x.setAttribute("aria-invalid", "true"));
          status.textContent = "赤い枠の欄で、どの申込か選んでください（あと" + waiting.length + unit + "）。";
          waiting[0].focus();
          return;
        }
        busy = true; go.disabled = true; go.textContent = "取り込んでいます…";
        const r = await send(sections.map(s => s.answer()));
        busy = false; go.disabled = false; go.textContent = "この内容で取り込む";
        if (r.offline) { status.textContent = r.error; go.focus(); return; }   // 選んだ内容を残したまま、もう一度押せる
        if (r.needs_entry_review) {
          const box = bg.querySelector(".modal-box");
          draw(r.review.events, r.error); box.scrollTop = 0; box.focus();
          return;
        }
        close();
        resolve(r);
      });
      draw(events);
      bg = T.openModal("組合せを取り込む前の確認", body, h("div", { className: "bi-foot" }, status, h("div", { className: "bi-btns" },
        h("button", { type: "button", className: "btn btn-ghost", onClick: () => { if (leave()) close(); } }, "やめる"), go)), { canDismiss: leave, trapFocus: true });
      bg.classList.add("bi-modal");
    });
  }

  // 組合せを取り込む。戻り値はサーバーの結果({error} を含む)。運営がやめたときは null(何も変わっていない)。
  // ask: 申込のない大会でも、取り込む前に確認を出す画面が渡す(文の頭に付ける)
  async function run(tournamentId, data, ask) {
    let checked;
    const post = async (extra) => {
      let r;
      try {
        // 読み込んだファイルに同じ名前の項目があっても使わない
        r = await T.api.post("/api/tournaments/" + encodeURIComponent(tournamentId) + "/bracket/import",
          { ...data, dry_run: undefined, entry_review: undefined, import_revision: checked?.import_revision,
            excluded_events: checked?.events.filter(e => e.error).map(e => e.event), ...extra });
      } catch (_) { return { error: "通信できませんでした。つながることを確かめて、もう一度押してください", offline: true }; }
      if (r?.needs_entry_review && r.review) checked = r.review;
      // 途中のサーバーのエラー画面など、JSONでない返事は {} になる。取り込めたことにしない
      return r && (r.success || r.error) ? r : { error: "サーバーの返事を読み取れませんでした。画面を開き直して、トーナメント表を確かめてください" };
    };
    const plan = await post({ dry_run: true });
    if (plan.error) return plan;
    const failed = plan.events.filter(e => e.error);
    if (failed.length === plan.events.length || (failed.length && (data.verify_draw || data.brackets?.some(p => p.verify_draw)))) {
      return { error: failed.length === 1 ? failed[0].error : failed.map(e => e.event + ": " + e.error).join(" / ") || "取り込む種目がありません" };
    }
    const replace = data.regenerate !== false;
    checked = plan;
    if (plan.has_entries || plan.needs_review || plan.events.length > 1 || plan.events.some(e => e.draw || (!ask && e.existing_matches))) return review(plan.events, replace, (entry_review) => post({ entry_review }));
    if (ask && !root.confirm(ask + "\n" + (replace ? "今ある同じ種目のトーナメント表は消えて、この組合せに入れ替わります。" : "今あるトーナメント表は残したまま、この組合せを足します。")
      + "\nこの大会に申込はないので、申込への影響はありません。")) return null;
    return post();
  }

  // 取り込んだあとに添える、申込との対応の人数(申込のない種目では空)
  function countsText(c) {
    return c ? "（" + ["申込のある出場者 " + c.linked, c.no_entry && "申込のない出場者 " + c.no_entry,
      c.not_in_table && "組合せにない申込 " + c.not_in_table].filter(Boolean).join("、") + "）" : "";
  }

  // 複数種目のうち取り込めなかった種目と理由(なければ空)
  const failedText = (r) => (r.imported || []).filter(x => x.error).map(x => x.event + ": " + x.error).join(" / ");

  root.BracketImport = { run, countsText, failedText };
})(window);
