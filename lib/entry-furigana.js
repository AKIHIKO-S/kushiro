// 申込フォームに入力されたふりがなを、選手DB(players)へ登録するための照合・登録。
// 規則(ktta-player-database スキル準拠・2026-12-02 オーナー指示):
//  - 引き当ては氏名(漢字)が一致する選手だけ。旧字畳み・空白除去は現行の名寄せと同じ(foldName/normName)。
//  - 選手DBにふりがなが無い選手だけ「補完」の候補にする。すでにある選手は自動では上書きしない。
//    申込側と食い違うときは「食い違い」として分けて見せ、個別に判断する(上書きは行ごとの明示指定のみ)。
//  - 同じ漢字の選手が複数いる(同姓同名)・申込どうしで読みが違うものは、一括の対象から外し、個別に選ぶ。
//  - ふりがなは全角ひらがなに揃える(カタカナ・半角カナは変換)。「せい めい」の空白は半角1つに揃える。
//  - 画面には氏名・ふりがなを出すが、監査ログには件数と担当コードしか残さない(server.js 側)。
"use strict";

// 全角ひらがな(+長音符・中黒・空白)だけで読めるものに揃える。揃えられなければ null。
function toHiraganaReading(raw) {
  let t = String(raw == null ? "" : raw).normalize("NFKC");           // 半角カナ→全角、全角英数→半角
  t = t.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)); // カタカナ→ひらがな
  t = t.replace(/ヷ|ヸ|ヹ|ヺ/g, "");                                  // 合成できない文字は不正扱い(下で弾く)
  t = t.replace(/[\s　]+/g, " ").trim();
  if (!t) return null;
  if (!/^[ぁ-ゖー・ゝゞ ]+$/.test(t)) return null;                      // ひらがな以外(漢字・英字・記号)は登録しない
  return t.replace(/・/g, " ").replace(/ +/g, " ").trim();
}

function create(deps) {
  const { sqlite, foldName, normName, normFuri } = deps;
  const nameKey = (s) => foldName(normName(s));

  // 申込(取り消し・却下を除く)から、氏名とふりがなの組を集める
  function collectEntrySources() {
    const rows = sqlite.prepare(`SELECT id, name, furigana, partner_name, partner_furigana, is_doubles
      FROM entrants WHERE COALESCE(status,'confirmed') NOT IN ('cancelled','rejected')`).all();
    const out = [];
    for (const r of rows) {
      if (String(r.name || "").trim() && String(r.furigana || "").trim()) out.push({ name: r.name, furigana: r.furigana });
      if (r.is_doubles && String(r.partner_name || "").trim() && String(r.partner_furigana || "").trim()) {
        out.push({ name: r.partner_name, furigana: r.partner_furigana });
      }
    }
    return out;
  }

  // 照合の結果を返す(DBは変えない)
  function preview() {
    const sources = collectEntrySources();
    const byKey = new Map();   // 漢字キー → { name, readings: Map(読みキー → {to, n}) }
    let invalid = 0;
    for (const s of sources) {
      const to = toHiraganaReading(s.furigana);
      if (!to) { invalid++; continue; }
      const k = nameKey(s.name);
      if (!k) continue;
      let g = byKey.get(k);
      if (!g) { g = { name: String(s.name).trim(), readings: new Map() }; byKey.set(k, g); }
      const rk = normFuri(to);
      const r = g.readings.get(rk);
      if (r) r.n++; else g.readings.set(rk, { to, n: 1 });
    }
    const players = sqlite.prepare(`SELECT id, name, furigana, team FROM players WHERE merged_into IS NULL`).all();
    const pByKey = new Map();
    for (const p of players) {
      const k = nameKey(p.name);
      if (!k) continue;
      if (!pByKey.has(k)) pByKey.set(k, []);
      pByKey.get(k).push(p);
    }
    const res = { fill: [], conflict: [], ambiguous: [], multi_reading: [], counts: { fill: 0, conflict: 0, ambiguous: 0, multi_reading: 0, match: 0, no_player: 0, invalid, sources: sources.length } };
    for (const [k, g] of byKey) {
      const list = pByKey.get(k) || [];
      const variants = [...g.readings.values()].map((r) => ({ to: r.to, n: r.n })).sort((a, b) => b.n - a.n);
      if (!list.length) { res.counts.no_player++; continue; }
      if (list.length > 1) {   // 同姓同名: 一括の対象から外し、個別に選ぶ
        res.ambiguous.push({ name: g.name, variants, players: list.map((p) => ({ player_id: p.id, team: p.team || "", current: p.furigana || "" })) });
        continue;
      }
      const p = list[0];
      const cur = String(p.furigana || "").trim();
      if (cur) {
        if (variants.some((v) => normFuri(v.to) === normFuri(cur))) { res.counts.match++; continue; }
        res.conflict.push({ player_id: p.id, name: p.name, team: p.team || "", current: cur, variants });   // 食い違い: 自動では上書きしない
        continue;
      }
      if (variants.length > 1) {   // 申込どうしで読みが違う: 個別に選ぶ
        res.multi_reading.push({ player_id: p.id, name: p.name, team: p.team || "", variants });
        continue;
      }
      res.fill.push({ player_id: p.id, name: p.name, team: p.team || "", to: variants[0].to, n: variants[0].n });
    }
    res.counts.fill = res.fill.length;
    res.counts.conflict = res.conflict.length;
    res.counts.ambiguous = res.ambiguous.length;
    res.counts.multi_reading = res.multi_reading.length;
    return res;
  }

  // 登録: changes=[{player_id, to, overwrite?}]。画面から来た値は信用せず、いまの照合結果に在る組だけを書く。
  //  - 補完(overwrite なし): 選手DBのふりがなが空の人だけ。読みは申込側に実在するものだけ
  //  - 上書き(overwrite=true): 食い違い行の個別指定のみ(一括適用では送らない)
  function apply(changes) {
    const list = Array.isArray(changes) ? changes : [];
    const cur = preview();
    // 許可する組: player_id → { 読みキー → 読み }, 区分
    const allowFill = new Map(), allowOver = new Map();
    const addAllow = (m, id, to) => { if (!m.has(id)) m.set(id, new Map()); m.get(id).set(normFuri(to), to); };
    cur.fill.forEach((r) => addAllow(allowFill, r.player_id, r.to));
    cur.multi_reading.forEach((r) => r.variants.forEach((v) => addAllow(allowFill, r.player_id, v.to)));
    cur.ambiguous.forEach((a) => a.players.filter((p) => !String(p.current).trim()).forEach((p) => a.variants.forEach((v) => addAllow(allowFill, p.player_id, v.to))));
    cur.conflict.forEach((r) => r.variants.forEach((v) => addAllow(allowOver, r.player_id, v.to)));
    const fillStmt = sqlite.prepare(`UPDATE players SET furigana=?, updated_at=datetime('now','localtime') WHERE id=? AND COALESCE(furigana,'')='' AND merged_into IS NULL`);
    const overStmt = sqlite.prepare(`UPDATE players SET furigana=?, updated_at=datetime('now','localtime') WHERE id=? AND merged_into IS NULL`);
    const out = { updated: 0, overwritten: 0, skipped: 0 };
    const tx = sqlite.transaction(() => {
      for (const c of list) {
        const id = String((c && c.player_id) || ""), to = toHiraganaReading(c && c.to);
        if (!id || !to) { out.skipped++; continue; }
        const key = normFuri(to);
        if (c.overwrite === true) {
          const hit = allowOver.get(id) && allowOver.get(id).get(key);
          if (hit && overStmt.run(hit, id).changes) out.overwritten++; else out.skipped++;
        } else {
          const hit = allowFill.get(id) && allowFill.get(id).get(key);
          if (hit && fillStmt.run(hit, id).changes) out.updated++; else out.skipped++;
        }
      }
    });
    tx();
    return out;
  }

  return { preview, apply, toHiraganaReading };
}

module.exports = { create, toHiraganaReading };
