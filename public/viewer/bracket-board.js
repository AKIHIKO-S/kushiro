"use strict";
 // SVG罫線ボード(2026-07 #10 承認: 観戦ボード)。運営画面・印刷と同じ共有レイアウト
 // (TTBracketLayout)で座標を計算するため、自由配線の組み替え・スーパーシード・BYEの長線が
 // 紙の表とまったく同じ山で出る。表現は観戦向け: 行間広め(44px)・進行中は丹頂バッジ・
 // 勝者が確定した罫線は太い墨線・優勝は丹頂。確定済みの試合はタップで試合詳細。
 // 返り値: DOM要素 / 組めないデータ(1回戦欠落・共有モジュール未読込等)は null(カード式へ縮退)。
window.KTTABracketBoard = function(event,msAll,t,detail,watch) {
 const {h}=TT;
 try {
   if (typeof TTBracketLayout === "undefined") return null;
   const matches = msAll || [];
   // 公開ミラー等で next_match_id が届かない場合は標準配線を合成して描く(縮退経路)
   const wired = matches.some(m => m.next_match_id);
   if (watch && !wired && matches.length>1) return null;
   const wiring = wired ? null : TTBracketLayout.synthesizeStandardWiring(matches);
   let open = false;
   try {
     const cfg = typeof (t && t.event_config) === "string" ? JSON.parse(t.event_config || "[]") : ((t && t.event_config) || []);
     open = !!((cfg.find(c => c && c.name === event) || {}).open);
   } catch (e) {}
   const L = TTBracketLayout.computeBracketLayout(matches, { event, open, rowH: 44, wiring });
   if (!L) return null;
   const NS = "http://www.w3.org/2000/svg";
   const box = h("div", { className: "vbt-board" });
   const mkLine = (svg, x1, y1, x2, y2, w, color) => {
     const l = document.createElementNS(NS, "line");
     l.setAttribute("x1", x1); l.setAttribute("y1", y1);
     l.setAttribute("x2", x2); l.setAttribute("y2", y2);
     l.setAttribute("stroke", color || "#44403c");
     l.setAttribute("stroke-width", w || 1.5);
     l.setAttribute("shape-rendering", "crispEdges");
     svg.appendChild(l);
   };
   const mkText = (svg, x, y, txt, anchor, size, color, bold) => {
     const tx = document.createElementNS(NS, "text");
     tx.setAttribute("x", x); tx.setAttribute("y", y);
     tx.setAttribute("text-anchor", anchor || "start");
     tx.setAttribute("font-size", size || 10.5);
     tx.setAttribute("fill", color || "#6b7280");
     if (bold) tx.setAttribute("font-weight", "700");
     tx.setAttribute("font-family", "inherit");
     tx.setAttribute("paint-order", "stroke");
     tx.setAttribute("stroke", "#fff");
     tx.setAttribute("stroke-width", "3");
     tx.setAttribute("stroke-linejoin", "round");
     tx.textContent = txt;
     svg.appendChild(tx);
     return tx;
   };
   L.blocks.forEach((blk, b) => {
     if (L.nBlocks > 1) box.appendChild(h("div", { className: "vbt-board-blk" },
       String.fromCharCode(0xFF21 + b) + "ブロック"));
     const svg = document.createElementNS(NS, "svg");
     svg.setAttribute("viewBox", "0 0 " + L.W + " " + blk.height);
     svg.setAttribute("xmlns", NS);
     // コンテナ幅にフィットしつつ縮みすぎない(横スクロールで逃がす)
     svg.style.width = "100%";
     svg.style.height = "auto";
     svg.style.display = "block";
     svg.style.minWidth = (watch ? L.W : Math.min(L.W, 860)) + "px";
     // 勝者確定joinのy集合(勝ち上がりの道を太くする)
     const doneYs = new Set();
     blk.joins.forEach(j => {
       const mm = j.match;
       if (mm.status === "completed" && ((mm.result && mm.result.winner_name) || mm.winner_name)) doneYs.add(j.y);
     });
     blk.segments.forEach(sg => {
       const isRail = sg.x1 === 8 || sg.x2 === L.W - 8;
       const winLine = !isRail && sg.y1 === sg.y2 && doneYs.has(sg.y1);
       mkLine(svg, sg.x1, sg.y1, sg.x2, sg.y2, winLine ? (sg.w || 1.5) + 1 : (sg.w || 1.5), winLine ? "#1c1917" : "#44403c");
     });
     blk.rails.forEach(r => {
       const isL = r.side === "L", lf = r.leaf;
       // 氏名は罫線の外側(名前を書き始める側)に揃え、罫線の高さに置く(白フチで名前の下の罫線を消す
       // =「氏名→罫線→接続」の並び)。オーナー要望 2026-07-17。
       const xEnd = isL ? 10 : L.W - 10;
       const anc = isL ? "start" : "end";
       const entry = watch?.get(lf.eid);
       const nm = (entry?.no || lf.no) + ". " + lf.name;
       const text = mkText(svg, xEnd, r.lineY - (watch?14:1), !watch && lf.team ? nm + "　" + lf.team : nm, anc, watch?16:14, entry?.follow ? "#075e65" : "#1c1917", true);
       if (watch && lf.team) {
         const team=[...new Set(lf.team.split(" / "))].join(" / ");
         mkText(svg,xEnd,r.lineY+2,team,anc,12,"#526276");
       }
       if (entry?.follow) {
         text.setAttribute("text-decoration","underline");
         text.classList.add("lv-followed");
       }
     });
     blk.joins.forEach(j => {
       const mm = j.match;
       const winnerName = (mm.result && mm.result.winner_name) || mm.winner_name;
       const x = j.anchorSide === "L" ? j.xa + 3 : j.anchorSide === "R" ? j.xb - 3 : Math.round((j.xa + j.xb) / 2);
       const anc = j.anchorSide === "L" ? "start" : j.anchorSide === "R" ? "end" : "middle";
       const dy = j.kind === "blockFinal" ? 6 : 5;
       const done = mm.status === "completed" && winnerName && winnerName !== "BYE";
       if (done) {
         const champ = j.kind === "blockFinal" && L.nBlocks === 1;
         mkText(svg, x, j.y - dy, (champ ? "優勝 " : "") + winnerName, anc,
           champ ? 14.5 : 13, champ ? "#c01526" : "#1c1917", true);
       } else if (mm.status === "on_table") {
         // 試合中バッジ(丹頂の淡地)。テキスト実測に頼らず固定幅・中央合わせで安定させる。
         // セットカウント速報(m.live)が届いていれば「● 台5 2-1」まで出す(#4/#5の速報基盤)。
         const lv = mm.live && (mm.live.s1 || mm.live.s2) ? mm.live : null;
         const label = "● 台" + (mm.table_no || "?") + (lv ? " " + lv.s1 + "-" + lv.s2 : "");
         const bw = lv ? 86 : 56, bx = anc === "start" ? x : anc === "end" ? x - bw : x - bw / 2;
         const rc = document.createElementNS(NS, "rect");
         rc.setAttribute("x", bx); rc.setAttribute("y", j.y - dy - 12);
         rc.setAttribute("width", bw); rc.setAttribute("height", 16);
         rc.setAttribute("rx", 8); rc.setAttribute("fill", "#fdecee");
         svg.appendChild(rc);
         mkText(svg, bx + bw / 2, j.y - dy, label, "middle", 10.5, "#c01526", true);
       } else if (j.ss) {
         mkText(svg, x, j.y - dy, "スーパーシード戦", anc, 10.5, "#92400e", true);
       } else {
         const lbl = (mm.bracket_round || 1) + "-" + (mm.match_no || ((mm.bracket_pos || 0) + 1));
         mkText(svg, x, j.y - dy, "(" + lbl + "の勝者)", anc, 10.5, "#9ca3af");
       }
       // 確定済みはタップで試合詳細(カード式と同じ挙動)。join帯に透明ヒット領域を置く。
       if (done || (watch && mm.status==="on_table")) {
         const hit = document.createElementNS(NS, "rect");
         hit.setAttribute("x", Math.min(j.xa, j.xb) - 2); hit.setAttribute("y", j.y - (watch ? 30 : 20));
         hit.setAttribute("width", Math.abs(j.xb - j.xa) + 4); hit.setAttribute("height", watch ? 44 : 26);
         hit.setAttribute("fill", "transparent");
         hit.style.cursor = "pointer";
         hit.style.pointerEvents = "all";
         hit.addEventListener("click", () => detail(mm));
         if(watch) {
           hit.setAttribute("role","button");
           hit.setAttribute("tabindex","0");
           hit.setAttribute("aria-label",[mm.round,mm.player1_name,"対",mm.player2_name,mm.table_no && mm.table_no+"番台"].filter(Boolean).join(" "));
           hit.addEventListener("keydown",e=>{if(["Enter"," "].includes(e.key)){e.preventDefault();detail(mm);}});
         }
         svg.appendChild(hit);
       }
     });
     box.appendChild(svg);
   });
   // 複数ブロック(SS大会)の決勝T: ブロック横断の準決勝・決勝。未確定枠は「Ａブロック優勝」
   // 「(3-1の勝者)」のように供給元を実配線(incoming)の逆引きで注釈する(運営画面・印刷と同じ規則)。
   if (L.nBlocks > 1) {
     const byRPb = {};
     matches.forEach(m => { byRPb[(m.bracket_round || 1) + "_" + (m.bracket_pos || 0)] = m; });
     const blockName = (i) => String.fromCharCode(0xFF21 + i) + "ブロック";
     box.appendChild(h("div", { className: "vbt-board-blk" }, "決勝トーナメント"));
     const fbox = h("div", { className: "vbt-board-finals" });
     for (let r = L.blockRounds + 1; r <= L.totalRounds; r++) {
       const cnt = L.S / Math.pow(2, r);
       const col = h("div", { className: "vbt-fin-col" },
         h("div", { className: "vbt-fin-h" }, cnt === 1 ? "決勝" : cnt === 2 ? "準決勝" : cnt === 4 ? "準々決勝" : r + "回戦"));
       for (let q = 0; q < cnt; q++) {
         const mm = byRPb[r + "_" + q];
         const feed = (k) => {
           const nm = k === 1 ? (mm && mm.player1_name) : (mm && mm.player2_name);
           if (nm && nm !== "BYE") return h("b", {}, nm);
           const src = mm ? L.incoming.get(mm.id + ":" + k) : null;
           const label = !src ? "(未定)"
             : r === L.blockRounds + 1 ? (blockName(src.bracket_pos || 0) + "優勝")
             : "(" + src.bracket_round + "-" + (src.match_no || ((src.bracket_pos || 0) + 1)) + "の勝者)";
           return h("span", { className: "feed" }, label);
         };
         const wN = mm && ((mm.result && mm.result.winner_name) || mm.winner_name);
         const done = mm && mm.status === "completed" && wN && wN !== "BYE";
         const interactive = watch && (done || mm?.status==="on_table");
         const card = h("div", { role:interactive?"button":null,tabindex:interactive?"0":null,
           onKeydown:interactive?e=>{if(["Enter"," "].includes(e.key)){e.preventDefault();detail(mm);}}:null,
           className: "vbt-fin-m" + (mm && mm.status === "on_table" ? " live" : ""),
           onClick: ((done || (watch && mm?.status==="on_table")) && mm) ? (() => detail(mm)) : undefined,
           style: done ? { cursor: "pointer" } : {} },
           h("div", { className: "vbt-fin-no" }, r + "-" + (q + 1) +
             (mm && mm.status === "on_table" ? "　● 台" + (mm.table_no || "?") +
               (mm.live && (mm.live.s1 || mm.live.s2) ? " " + mm.live.s1 + "-" + mm.live.s2 : "") : "")),
           h("div", {}, feed(1)),
           h("div", { className: "vbt-fin-sep" }),
           h("div", {}, feed(2)),
           done ? h("div", { className: "vbt-fin-w" },
             (cnt === 1 ? "優勝 " : "勝者 ") + wN +
             (mm.winner_sets != null ? "　" + mm.winner_sets + "-" + (mm.loser_sets || 0) : "")) : null);
         col.appendChild(card);
       }
       fbox.appendChild(col);
     }
     box.appendChild(fbox);
   }
   return box;
 } catch (e) { return null; }
 };
