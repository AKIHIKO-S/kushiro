// ═══════════════════════════════════════════════════════
// 共通JS（admin/viewer共通ユーティリティ）
// ═══════════════════════════════════════════════════════
(function(global){
  'use strict';

  // ストレージ無効 / Safari プライベートモードで localStorage が例外を投げても画面が壊れないよう保護。
  // 正常時は何もせず本物の localStorage を使う。例外時のみメモリ実装に差し替える。
  try { var __lsProbe = '__ls_probe__'; global.localStorage.setItem(__lsProbe, '1'); global.localStorage.removeItem(__lsProbe); }
  catch (e) {
    try {
      var __mem = {};
      var __shim = {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(__mem, k) ? __mem[k] : null; },
        setItem: function (k, v) { __mem[k] = String(v); },
        removeItem: function (k) { delete __mem[k]; },
        clear: function () { __mem = {}; },
        key: function (i) { return Object.keys(__mem)[i] || null; },
      };
      Object.defineProperty(__shim, 'length', { get: function () { return Object.keys(__mem).length; } });
      Object.defineProperty(global, 'localStorage', { configurable: true, get: function () { return __shim; } });
    } catch (_e) {}
  }

  // flex の gap 非対応(Safari<14.1 / iOS<14.5)を検出して <html>.no-flexgap を付与。
  // CSS 側で gap ユーティリティに margin フォールバックを当てる。正常ブラウザでは何も付かない(無変更)。
  try {
    var __fg = document.createElement('div');
    __fg.style.cssText = 'display:flex;gap:1px;position:absolute;visibility:hidden;height:0;pointer-events:none';
    __fg.appendChild(document.createElement('div'));
    __fg.appendChild(document.createElement('div'));
    var __host = document.body || document.documentElement;
    __host.appendChild(__fg);
    var __gapOK = __fg.scrollWidth === 1;
    __host.removeChild(__fg);
    if (!__gapOK) document.documentElement.classList.add('no-flexgap');
  } catch (_e) {}

  const GENDERS = [{v:"male",l:"男子"},{v:"female",l:"女子"}];
  const CATS = [
    {v:"elementary",l:"小学生"},{v:"middle",l:"中学生"},{v:"high",l:"高校生"},
    {v:"university",l:"大学生"},{v:"general",l:"一般"},{v:"individual",l:"個人"}
  ];
  // 値→ラベル。CATS(ドロップダウン用)に無い区分は inferGenderCategory が返す全カテゴリを
  // ここで一元的にフォールバック(large=ラージ 等。複数画面でのラベル不一致=取違えを防ぐ)。
  const CAT_EXTRA = { senior: "シニア", junior: "ジュニア", youth: "ユース", large: "ラージ", student: "中高生" };
  function catLabel(v) {
    const f = CATS.find(c => c.v === v);
    if (f) return f.l;
    if (CAT_EXTRA[v]) return CAT_EXTRA[v];
    return v ? v : "未設定";
  }
  const EV_TYPES = ["シングルス","ダブルス","団体戦","混合ダブルス"];
  const ROUNDS = [
    "決勝","準決勝","準々決勝","ベスト16","ベスト32",
    "6回戦","5回戦","4回戦","3回戦","2回戦","1回戦","予選リーグ"
  ];
  const PLACES = [
    {v:1,l:"優勝",c:"#ca8a04"},
    {v:2,l:"準優勝",c:"#6b7280"},
    {v:3,l:"3位",c:"#b45309"}
  ];

  // ── DOMユーティリティ ──
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) Object.entries(attrs).forEach(([k, v]) => {
      if (v == null || v === false) return;
      if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k.startsWith("on") && typeof v === "function") {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      }
      else if (k === "className") el.className = v;
      else if (k === "innerHTML") el.innerHTML = v;
      else if (k === "dataset" && typeof v === "object") Object.assign(el.dataset, v);
      else el.setAttribute(k, v);
    });
    children.flat(Infinity).forEach(c => {
      if (c == null || c === false) return;
      el.appendChild(typeof c === "string" || typeof c === "number"
        ? document.createTextNode(String(c)) : c);
    });
    return el;
  }

  function esc(s) {
    // HTML特殊文字をエスケープ。引用符(" ')も対象にして、属性値に展開された場合の
    // 属性インジェクション(XSS)も防ぐ。テキスト/属性どちらの文脈でも安全。
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  // ── APIクライアント ──
  const api = {
    // 値は認証済み状態だけを表すマーカー。鍵・パスワード・トークンは保持しない。
    adminKey: "",
    baseUrl: "",
    _headers() {
      return { "Content-Type": "application/json" };
    },
    onConflict: null,   // 同時編集の衝突(409 conflict)を受けた時にアプリが差し込むフック
    async _json(r) {
      const j = await r.json().catch(() => ({}));
      // 楽観ロックの衝突(他の端末が先に更新)を中央で検知してアプリへ通知(通知/再読込はフック側)。
      if (r && r.status === 409 && j && j.conflict && typeof this.onConflict === "function") {
        try { this.onConflict(j); } catch (e) {}
      }
      return j;
    },
    request(url, init) {
      return global.LoginSecurity?.request ? global.LoginSecurity.request(url, init) : fetch(url, init);
    },
    async get(url) {
      const ops = /\/(?:operations|live|ops-version|team-rosters|best8)(?:[?]|$)/.test(url);
      const r = await this.request(this.baseUrl + url, { headers: this._headers(), credentials: "same-origin",
        ...(ops ? { cache:"no-store", signal:globalThis.AbortSignal?.timeout?.(10000) } : {}) });
      const stamp = Number(r.headers?.get?.("X-KTTA-Time"));
      if (ops && r.ok && stamp > 0) clock = { stamp, at:performance.now() };
      return r.json();
    },
    async post(url, data) {
      const matchWrite = /^\/api\/(?:matches\/|(?:public\/)?match-paper\/|tournaments\/[^/]+\/papers\/)/.test(url);
      const r = await this.request(this.baseUrl + url, {
        method: "POST", headers: this._headers(), credentials: "same-origin",
        ...(matchWrite ? { signal:globalThis.AbortSignal?.timeout?.(12000), redirect:"error" } : {}),
        body: JSON.stringify(data || {})
      });
      const reply = await this._json(r);
      if (matchWrite && (!reply || typeof reply!=="object" || !Object.keys(reply).length || (!r.ok && !reply.error)))
        throw Error("応答を確認できません。通信と最新の台配置を確認してください。");
      return reply;
    },
    async put(url, data) {
      const r = await this.request(this.baseUrl + url, {
        method: "PUT", headers: this._headers(), credentials: "same-origin",
        body: JSON.stringify(data || {})
      });
      return this._json(r);
    },
    async del(url) {
      const r = await this.request(this.baseUrl + url, {
        method: "DELETE", headers: this._headers(), credentials: "same-origin"
      });
      return this._json(r);
    },
    async loginAdmin(key, operator) {
      const r = await fetch(this.baseUrl + "/api/auth/admin/session", {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
        body: JSON.stringify({ key: key || "", operator: operator || "" }),
      });
      const j = await this._json(r);
      this.adminKey = r.ok && j && j.ok ? "session" : "";
      return j;
    },
    async refreshSession() {
      const r = await fetch(this.baseUrl + "/api/auth/session", { credentials: "same-origin", signal:globalThis.AbortSignal?.timeout?.(10000) });
      const j = await r.json().catch(() => ({}));
      this.adminKey = j && (j.principal_type === "admin" || j.principal_type === "owner") ? "session" : "";
      return j;
    },
  };

  // ── オフライン耐性: 書込みのリトライキュー (op_id 冪等) ───────────────
  // 会場の WiFi 断で結果入力が「無言で消える/二重入力」になるのを防ぐ。
  // opSend: 即時送信を試み、ネット断なら localStorage に積んで自動再送。
  // 各 op に op_id を付け、サーバ側で冪等判定して二重適用を防止する。
  (function () {
    const QKEY = "tt_op_queue_v1";
    const QMAX = 300;   // 送信待ちの上限。無制限だと localStorage 枯渇(QuotaExceeded)で新規opが黙って落ちる
    const listeners = [];
    function loadQ() { try { return JSON.parse(localStorage.getItem(QKEY) || "[]"); } catch (e) { return []; } }
    function saveQ(q) {
      if (q.length > QMAX) return false;
      try { localStorage.setItem(QKEY, JSON.stringify(q)); } catch (e) { return false; }
      notify();
      return true;
    }
    const queueError = () => ({ error:"未送信の操作を保存できません。入力画面のまま再接続し、最新の状態を確認してください。" });
    function removeSent(item) {
      // 他タブも同時に再送できるため、現在の先頭を無条件で取り除かない。
      return saveQ(loadQ().filter(x => x.op_id !== item.op_id));
    }
    function notify() { const n = loadQ().length; listeners.forEach(cb => { try { cb(n, api.online); } catch (e) {} }); }
    function uuid() { try { return crypto.randomUUID(); } catch (e) { return "op-" + Date.now() + "-" + Math.random().toString(16).slice(2); } }

    api.online = (typeof navigator === "undefined") ? true : (navigator.onLine !== false);
    api.onPending = function (cb) { listeners.push(cb); try { cb(loadQ().length, api.online); } catch (e) {} };
    api.pendingCount = function () { return loadQ().length; };
    api.pendingTags = function () { const s = {}; loadQ().forEach(o => { if (o.tag) s[o.tag] = true; }); return s; };
    api.hasPending = function (tag) { return !!(tag && api.pendingTags()[tag]); };
    api.onQueueFlushed = null; // アプリ側で再描画したい時に差し込む

    // 応答は status まで見る。2xx か X-Idempotent-Replay(既適用)=成功、5xx=一時障害(残して再試行)、
    // 4xx=恒久エラー(再送不可)。旧実装は応答が返れば成否問わず除去しており、5xx/401で
    // 未適用なのに finish/correct を取りこぼしていた(本部の書込みキュー=結果消失)。
    function deliver(item) {
      const headers = api._headers();
      if (item.op_id) headers["X-Op-Id"] = item.op_id;
      return fetch(api.baseUrl + item.url, {
        method: item.method, headers, redirect:"error", signal:globalThis.AbortSignal?.timeout?.(12000),
        body: (item.method === "DELETE") ? undefined : JSON.stringify(item.body || {}),
      }).then(async (r) => ({
        ok: r.ok,
        status: r.status,
        replay: !!(r.headers && r.headers.get && r.headers.get("X-Idempotent-Replay") === "1"),
        // 会場Wi-Fiのログイン画面や途中で切れた本文を送信成功とみなさない。
        json: await r.json(),
      }));
    }
    const temporary = res => res.status>=500 || [408,425,429].includes(res.status) ||
      !res.json || typeof res.json!=="object" || Array.isArray(res.json) ||
      (res.ok && !Object.keys(res.json).length);

    api.onQueueDrop = null;  // 4xx恒久エラーで破棄した op をアプリへ通知 (任意)
    let flushing = false;
    api.flushQueue = async function () {
      if (flushing) return;
      flushing = true;
      let delivered = 0;
      try {
        let q = loadQ();
        while (q.length) {
          const item = q[0];
          let res;
          try {
            res = await deliver(item);
          } catch (e) {
            break;                        // ネット断: 中断して残す(次回再試行)
          }
          if (temporary(res)) break;
          if (res.ok || res.replay) {
            if (!removeSent(item)) break; q = loadQ(); delivered++;   // 適用成功 or 既適用 → 除去
          } else if (res.status === 401 && (item.keep401 || api.keepOn401)) {
            break;                        // 管理のログイン切れ: ログインし直せば送れるので残す
          } else {
            // 4xx(検証/認可/競合)は再送しても通らない。先頭で詰まらせないよう除去し記録。
            const dropped = item;
            if (item.body?.if_match) {
              // 氏名は保存せず、送れなかった操作を本部が見直せるようにする。
              try {
                const key = "tt_op_review_v2";
                const rows = JSON.parse(localStorage.getItem(key) || "[]");
                const b = item.body;
                rows.push({ tid:b.op_tid, id:item.tag, ts:item.ts, action:item.url.split("/").pop(),
                  table:b.table_no, winner:b.winner_slot, win:b.winner_sets, loss:b.loser_sets, walkover:b.walkover });
                localStorage.setItem(key,JSON.stringify(rows));
              } catch { break; }
            }
            if (!removeSent(item)) break;
            q = loadQ();
            console.warn("opQueue: 恒久エラー(status " + res.status + ")で破棄:", dropped && dropped.url);
            try { if (typeof api.onQueueDrop === "function") api.onQueueDrop(dropped, res.status, res.json); } catch (e) {}
          }
        }
        if (delivered && api.online !== true) { api.online = true; notify(); }
      } finally {
        flushing = false; notify();
        if (delivered && typeof api.onQueueFlushed === "function") { try { api.onQueueFlushed(delivered); } catch (e) {} }
      }
    };

    // 書込み送信。成功時=サーバ応答JSON / ネット断時=キューに積み {queued:true, op_id}
    // opts: { op_id?, tag? }  tag は「この対戦の送信待ち」などの目印
    api.opSend = async function (method, url, data, opts) {
      opts = opts || {};
      const op_id = opts.op_id || uuid();
      if (opts.token && api.hasPending(opts.tag)) return { error:"この対戦はすでに送信待ちです。復帰後の台配置を確認してください。" };
      const body = Object.assign({}, data || {}, { op_id }, opts.token ? { if_match:opts.token, op_tid:opts.tid } : {});
      const item = { op_id, method, url, body, tag: opts.tag || "", ts: Date.now() };
      if (api.keepOn401) item.keep401 = true;   // 管理画面で作った操作
      let res;
      try {
        res = await deliver(item);        // オンライン: 即時送信
      } catch (e) {
        const q = loadQ(); q.push(item); if (!saveQ(q)) return queueError();   // ネット断: キューへ
        api.online = false; notify();
        return { queued: true, op_id };
      }
      if (temporary(res)) {                           // 混雑や一時障害は同じ操作番号で再試行
        const q = loadQ(); q.push(item); if (!saveQ(q)) return queueError(); notify();
        return { queued: true, op_id, retry: true };
      }
      if (res.ok || res.replay) return res.json;
      if (res.status === 401 && item.keep401) {        // ログイン切れ: 送信待ちに残し、ログイン後に自動で送る
        const q = loadQ(); q.push(item); if (!saveQ(q)) return queueError(); notify();
        return { queued: true, op_id, auth: true };
      }
      // 同時編集の衝突(他端末が先に確定): 再送しても通らないので通知して呼出側へ返す
      if (res.status === 409 && res.json && res.json.conflict && typeof api.onConflict === "function") {
        try { api.onConflict(res.json); } catch (e) {}
      }
      return res.json;                                 // 4xx 恒久エラー: 応答をそのまま返す(呼出側がエラー表示)
    };

    if (typeof window !== "undefined") {
      window.addEventListener("online", () => { api.online = true; notify(); api.flushQueue(); });
      window.addEventListener("offline", () => { api.online = false; notify(); });
      setInterval(() => { if (loadQ().length) api.flushQueue(); }, 8000);
      setTimeout(() => { if (loadQ().length) api.flushQueue(); }, 1500);
    }
  })();

  // ── アプリ本体のオフラインキャッシュ(Service Worker・network-first) ──
  // 会場WiFi断/リロードでも画面が出るように /sw.js(scope "/") を登録。オンライン時は常にネット最新
  // (古コード固着なし)。push 通知が有効な viewer は /viewer/sw.js が別途 import で同等のキャッシュを持つ。
  (function registerShellSW() {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || typeof location === "undefined") return;
    if (!/^\/(admin|viewer|ref)/.test(location.pathname) && location.pathname !== "/") return;
    try { navigator.serviceWorker.register("/sw.js").catch(function () {}); } catch (e) {}
  })();

  // ── 所要時間フォーマット (秒 → "12分" / "1時間5分" / "45秒") ──
  function fmtDuration(sec) {
    sec = parseInt(sec) || 0;
    if (sec <= 0) return "";
    if (sec < 60) return sec + "秒";
    const m = Math.round(sec / 60);
    if (m < 60) return m + "分";
    return Math.floor(m / 60) + "時間" + (m % 60 ? (m % 60) + "分" : "");
  }

  // 結果スコア表示。両方0は「勝者のみ入力」なので "○"(勝ち) を返す。
  // それ以外は "勝-敗" (例 "3-1")。winSymbol で記号を上書き可能。
  function fmtScore(ws, ls, opts) {
    ws = parseInt(ws) || 0; ls = parseInt(ls) || 0;
    if (ws === 0 && ls === 0) return (opts && opts.winSymbol) || "○";
    return ws + "-" + ls;
  }

  // ── 経過時間 (呼出→現在) を1分ごとにカウントアップ ──
  // 日時文字列(localtime "YYYY-MM-DD HH:MM:SS" or ISO)からの経過分を返す。
  let clock;
  function serverNow() { return clock ? clock.stamp + performance.now() - clock.at : Date.now(); }
  function elapsedMinSince(sinceStr) {
    if (!sinceStr) return null;
    const t0 = Date.parse(String(sinceStr).replace(" ", "T"));
    if (isNaN(t0)) return null;
    const min = Math.floor((serverNow() - t0) / 60000);
    return min >= 0 ? min : null;
  }
  function fmtElapsedClock(sinceStr) {
    const m = elapsedMinSince(sinceStr);
    if (m == null) return "";
    return m < 60 ? (m + "分") : (Math.floor(m / 60) + "時間" + (m % 60) + "分");
  }
  // ページ内の全 [data-elapsed-since] を「経過 N分」に更新し、30秒ごとに自動更新。
  // (LIVE/進行管理は変化検知でしか再描画しないため、独立タイマーで時計を進める)
  function startElapsedTicker() {
    const upd = () => {
      const els = (typeof document !== "undefined")
        ? document.querySelectorAll("[data-elapsed-since]") : [];
      els.forEach(el => {
        const txt = fmtElapsedClock(el.getAttribute("data-elapsed-since"));
        const prefix = el.getAttribute("data-elapsed-prefix");
        const next = txt ? ((prefix != null ? prefix : "経過 ") + txt) : "";
        if (el.textContent !== next) el.textContent = next;
      });
    };
    upd();
    if (!startElapsedTicker._t && typeof setInterval !== "undefined") {
      startElapsedTicker._t = setInterval(upd, 30000);
    }
  }

  // ── 選手の数値化スタッツ (卓球向け) ──
  // player.matches (getMatchesByPlayer: BYE/不戦勝除外済・tournament_name/date付) から算出。
  function computePlayerStats(player) {
    const pid = player && player.id;
    const wonBy = m => m.winner_id === pid || m.winner_partner_id === pid;
    const ms = ((player && player.matches) || []).filter(m => pid && m && !m.is_walkover &&
      (wonBy(m) || m.loser_id === pid || m.loser_partner_id === pid));
    let wins = 0, losses = 0, setsWon = 0, setsLost = 0, fullW = 0, fullL = 0, scoredWins = 0, scoredLosses = 0;
    const byT = {}, byE = {}, byM = {}, byOpp = {}, byBranch = {}, grp = {};
    const scoreW = {}, scoreL = {}, byRound = {}, byOppTeam = {};   // 分布/ラウンド別/相手所属 (野球的指標 #250/#251)
    let shutoutW = 0, shutoutL = 0;                  // 完封勝ち(相手0セット) / 被完封
    let killW = 0, killN = 0, upsetL = 0, upsetN = 0;   // 対格上勝/対格上数, 格下取りこぼし/対格下数 (#250)
    let ptsFor = 0, ptsAgainst = 0, gamesScored = 0, deuceW = 0, deuceN = 0;  // ゲーム別点数 → 得点率/デュース勝率
    const time = { am: { w: 0, l: 0 }, pm: { w: 0, l: 0 }, eve: { w: 0, l: 0 } };
    // 到達ラウンドの深さ: ベスト16=1, 準々決勝=2, 準決勝=3, 決勝=4 (準々/準 を先に判定)
    const roundRanks = new Map([["準々決勝",2], ["準決勝",3], ["決勝",4], ["ベスト16",1], ["ﾍﾞｽﾄ16",1]]);
    const roundRank = r => roundRanks.get(String(r || "").trim()) || 0;
    const hourOf = (s) => { const mm = /\s(\d{2}):/.exec(String(s || "")); return mm ? parseInt(mm[1]) : null; };
    // 古い順 (連勝計算用)
    const chrono = ms.slice().sort((a, b) =>
      String(a.tournament_date || "").localeCompare(String(b.tournament_date || "")) ||
      (a.round_order || 0) - (b.round_order || 0) || (a.match_no || 0) - (b.match_no || 0));
    let cur = 0, longest = 0;
    chrono.forEach(m => {
      const won = wonBy(m);
      if (won) { wins++; cur++; if (cur > longest) longest = cur; } else { losses++; cur = 0; }
      const ws = m.winner_sets || 0, ls = m.loser_sets || 0;
      const tk = (m.tournament_name || "?") + "" + (m.tournament_date || "");
      (byT[tk] = byT[tk] || { name: m.tournament_name || "?", date: m.tournament_date || "", w: 0, l: 0 })[won ? "w" : "l"]++;
      const ek = m.event || "?";
      (byE[ek] = byE[ek] || { event: ek, w: 0, l: 0 })[won ? "w" : "l"]++;
      // 勝敗だけの過去戦績は、ゲーム数・完封率の分母にも入れない。
      if (ws > ls && ls >= 0) {
        setsWon += won ? ws : ls; setsLost += won ? ls : ws;
        if (ls === ws - 1 && ws > 1) { if (won) fullW++; else fullL++; }
        const dk = won ? ws + "-" + ls : ls + "-" + ws;
        if (won) { scoredWins++; scoreW[dk] = (scoreW[dk] || 0) + 1; if (ls === 0) shutoutW++; }
        else { scoredLosses++; scoreL[dk] = (scoreL[dk] || 0) + 1; if (ls === 0) shutoutL++; }
      }
      const rkey = (m.round && String(m.round).trim()) || "";
      if (rkey) (byRound[rkey] = byRound[rkey] || { name: rkey, order: m.round_order || 99, w: 0, l: 0 })[won ? "w" : "l"]++;
      const ym = String(m.tournament_date || "").slice(0, 7);
      if (ym) (byM[ym] = byM[ym] || { ym: ym, w: 0, l: 0 })[won ? "w" : "l"]++;
      const oppName = won ? (m.loser_name || "") : (m.winner_name || "");
      if (oppName) (byOpp[oppName] = byOpp[oppName] || { name: oppName, w: 0, l: 0 })[won ? "w" : "l"]++;
      // 対 支部別: 相手の所属を「公式支部」に正規化できた時のみ支部単位で集計。
      // (正規化できない=所属チーム名そのままは支部別ではないので除外。所属チーム別に化けるのを防止)
      const oppTeam = won ? (m.loser_team || "") : (m.winner_team || "");
      const oppBranch = normalizeBranch(oppTeam || "") || "";
      const isOfficialBranch = /支部$/.test(oppBranch) && HOKKAIDO_BRANCHES.indexOf(oppBranch.replace(/支部$/, "")) >= 0;
      if (isOfficialBranch) (byBranch[oppBranch] = byBranch[oppBranch] || { name: oppBranch, w: 0, l: 0 })[won ? "w" : "l"]++;
      // よく対戦する所属チーム分布 (#251)
      if (oppTeam) (byOppTeam[oppTeam] = byOppTeam[oppTeam] || { name: oppTeam, w: 0, l: 0 })[won ? "w" : "l"]++;
      // 対シード(格上撃破/格下取りこぼし) + ゲーム別点数→得点率 (#250 / 得点率)
      const iAmP1 = m.winner_slot ? ((m.winner_slot === 1) === won) : pid === m.player1_id;
      const iAmP2 = m.winner_slot ? ((m.winner_slot === 2) === won) : pid === m.player2_id;
      if (iAmP1 || iAmP2) {
        const mySeed = iAmP1 ? (m.player1_seed || 0) : (m.player2_seed || 0);
        const oppSeed = iAmP1 ? (m.player2_seed || 0) : (m.player1_seed || 0);
        if (oppSeed > 0 && (mySeed === 0 || oppSeed < mySeed)) { killN++; if (won) killW++; }       // 相手が格上
        if (mySeed > 0 && (oppSeed === 0 || oppSeed > mySeed)) { upsetN++; if (!won) upsetL++; }     // 相手が格下
        if (Array.isArray(m.sets)) m.sets.forEach(s => {
          if (Array.isArray(s) && s.length === 2) {
            const mine = iAmP1 ? (parseInt(s[0]) || 0) : (parseInt(s[1]) || 0);
            const op = iAmP1 ? (parseInt(s[1]) || 0) : (parseInt(s[0]) || 0);
            if (mine || op) { ptsFor += mine; ptsAgainst += op; gamesScored++;
              if (Math.min(mine, op) >= 10) { deuceN++; if (mine > op) deuceW++; } }  // デュース(10-10〜)
          }
        });
      }
      const hr = hourOf(m.finished_at);
      if (hr != null) { const tb = hr < 12 ? "am" : (hr < 16 ? "pm" : "eve"); time[tb][won ? "w" : "l"]++; }
      const gk = (m.tournament_id || "") + "|" + (m.event || "");
      const g = grp[gk] = grp[gk] || { deepest: 0, champ: false };
      const rk = roundRank(m.round);
      if (rk > g.deepest) g.deepest = rk;
      if (rk === 4 && won) g.champ = true;
    });
    const recent = ms.slice(0, 10).map(m => (wonBy(m) ? "W" : "L")); // 新しい順 (queryがdate DESC)
    // 対戦時間 (duration_sec: 呼出→結果入力)。0や異常値は除外。
    const durs = ms.map(m => parseInt(m.duration_sec) || 0).filter(d => d > 0 && d < 24 * 3600);
    const avgDur = durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 0;
    const maxDur = durs.length ? Math.max.apply(null, durs) : 0;
    const total = wins + losses;
    const pctOf = (w, n) => (n ? Math.round((w / n) * 100) : 0);
    const setsTotal = setsWon + setsLost;
    const tournaments = Object.values(byT)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .map(t => ({ name: t.name, date: t.date, w: t.w, l: t.l, total: t.w + t.l, rate: pctOf(t.w, t.w + t.l) }));
    const events = Object.values(byE)
      .sort((a, b) => (b.w + b.l) - (a.w + a.l))
      .map(e => ({ event: e.event, w: e.w, l: e.l, total: e.w + e.l, rate: pctOf(e.w, e.w + e.l) }));
    const months = Object.values(byM).sort((a, b) => b.ym.localeCompare(a.ym))
      .map(x => ({ ym: x.ym, w: x.w, l: x.l, total: x.w + x.l, rate: pctOf(x.w, x.w + x.l) }));
    const h2h = Object.values(byOpp).sort((a, b) => (b.w + b.l) - (a.w + a.l))
      .map(o => ({ name: o.name, w: o.w, l: o.l, total: o.w + o.l, rate: pctOf(o.w, o.w + o.l) }));
    const branches = Object.values(byBranch).sort((a, b) => (b.w + b.l) - (a.w + a.l))
      .map(b => ({ name: b.name, w: b.w, l: b.l, total: b.w + b.l, rate: pctOf(b.w, b.w + b.l) }));
    const byTime = [["am", "午前"], ["pm", "午後"], ["eve", "夕方〜"]]
      .map(kv => ({ label: kv[1], w: time[kv[0]].w, l: time[kv[0]].l, total: time[kv[0]].w + time[kv[0]].l, rate: pctOf(time[kv[0]].w, time[kv[0]].w + time[kv[0]].l) }))
      .filter(x => x.total > 0);
    const grps = Object.values(grp);
    // 最終成績 (各 大会×種目 で「実際に到達した位置」を1つだけ計上)
    const rounds = {
      entries: grps.length,
      champion: grps.filter(g => g.champ).length,
      runnerup: grps.filter(g => !g.champ && g.deepest >= 4).length, // 決勝で敗退
      best4: grps.filter(g => g.deepest === 3).length,
      best8: grps.filter(g => g.deepest === 2).length,
      best16: grps.filter(g => g.deepest === 1).length,
    };
    const fullTotal = fullW + fullL;
    return {
      total, wins, losses, rate: pctOf(wins, total),
      setsWon, setsLost, scored: scoredWins + scoredLosses, setRate: setsTotal ? pctOf(setsWon, setsTotal) : null,
      avgWon: scoredWins + scoredLosses ? (setsWon / (scoredWins + scoredLosses)).toFixed(1) : null,
      avgLost: scoredWins + scoredLosses ? (setsLost / (scoredWins + scoredLosses)).toFixed(1) : null,
      fullSet: { w: fullW, l: fullL, total: fullTotal, rate: pctOf(fullW, fullTotal) },
      recent, streakCurrent: cur, streakLongest: longest,
      avgDur, maxDur, durCount: durs.length, totalDur: durs.reduce((a, b) => a + b, 0),
      tournaments, events, months, h2h, byTime, rounds, branches,
      scoreDist: {
        win: Object.entries(scoreW).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ k, n })),
        lose: Object.entries(scoreL).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ k, n })),
      },
      shutout: { w: shutoutW, l: shutoutL, scoredWins, scoredLosses,
        winRate: scoredWins ? pctOf(shutoutW, scoredWins) : null, loseRate: scoredLosses ? pctOf(shutoutL, scoredLosses) : null },
      rounds_wl: Object.values(byRound).sort((a, b) => a.order - b.order)
        .map(r => ({ name: r.name, w: r.w, l: r.l, total: r.w + r.l, rate: pctOf(r.w, r.w + r.l) })),
      oppTeams: Object.values(byOppTeam).sort((a, b) => (b.w + b.l) - (a.w + a.l))
        .map(o => ({ name: o.name, w: o.w, l: o.l, total: o.w + o.l, rate: pctOf(o.w, o.w + o.l) })),
      seedBattle: { killW, killN, killRate: pctOf(killW, killN), upsetL, upsetN },
      points: {
        games: gamesScored,
        rate: (ptsFor + ptsAgainst) ? Math.round(ptsFor / (ptsFor + ptsAgainst) * 100) : 0,
        avgFor: gamesScored ? (ptsFor / gamesScored).toFixed(1) : "0",
        avgAgainst: gamesScored ? (ptsAgainst / gamesScored).toFixed(1) : "0",
      },
      pointDiff: ptsFor - ptsAgainst,                                  // 得点デフ(総得点-総失点) #野球的
      deuce: { w: deuceW, n: deuceN, rate: pctOf(deuceW, deuceN) },    // デュース(10-10〜)勝率
      recent10: (() => { const w = recent.filter(r => r === "W").length; return { w, n: recent.length, rate: pctOf(w, recent.length) }; })(),
      finalGame: { w: fullW, n: fullW + fullL, rate: pctOf(fullW, fullW + fullL) },  // ファイナルゲーム(接戦)勝率
    };
  }

  // ── 選手スタッツ セクション (閲覧/admin 共通描画) ──
  function playerStatsSection(player, opts) {
    opts = opts || {};
    const avg = opts.averages || null;
    const st = computePlayerStats(player);
    const wrap = h("div", {});
    if (!st.total) {
      wrap.appendChild(h("div", { className: "section-title" }, "数値で見る成績"));
      wrap.appendChild(h("div", { className: "pstat-empty" }, "記録された試合がまだありません。"));
      return wrap;
    }
    const tile = (v, l, s, cmp) => h("div", { className: "pstat-tile" },
      h("div", { className: "pstat-v" }, v), h("div", { className: "pstat-l" }, l),
      s ? h("div", { className: "pstat-s" }, s) : null, cmp || null);
    // 全試合平均との相対 (比較できる指標のみ)。勝率/セット率/フルセット勝率は
    // 全対戦が勝敗1:1のため平均50%が基準。平均対戦時間は全試合の集計平均と比較。
    const deltaTxt = (d, unit) => d > 0 ? "▲ +" + d + unit : (d < 0 ? "▼ −" + Math.abs(d) + unit : "＝ 同等");
    const cmpPct = (val, base, higherGood) => {
      if (val == null) return null;
      const d = Math.round((val - base) * 10) / 10;
      const tone = d === 0 ? "even" : ((d > 0) === !!higherGood ? "up" : "down");
      return h("div", { className: "pstat-cmp " + tone },
        h("span", { className: "pstat-cmp-a" }, "全体平均 " + base + "%"),
        h("span", { className: "pstat-cmp-d" }, deltaTxt(d, "pt")));
    };
    const cmpDur = (sec, avgSec) => {
      if (!sec || !avgSec) return null;
      const d = Math.round((sec - avgSec) / 60);
      return h("div", { className: "pstat-cmp even" },
        h("span", { className: "pstat-cmp-a" }, "全体平均 " + fmtDuration(avgSec)),
        h("span", { className: "pstat-cmp-d" }, deltaTxt(d, "分")));
    };
    const bar = (rate) => h("span", { className: "pstat-bar" },
      h("i", { className: (rate >= 50 ? "hi" : ""), style: { width: Math.max(3, Math.min(100, rate || 0)) + "%" } }));
    const rateRow = (label, o) => h("div", { className: "pstat-row" },
      h("span", { className: "pstat-rk" }, label),
      h("span", { className: "pstat-rv" }, o.w + "勝 " + o.l + "敗"),
      bar(o.rate),
      h("span", { className: "pstat-rp" + (o.rate >= 50 ? " hi" : "") }, o.rate + "%"));
    const table = (rows) => { const t = h("div", { className: "pstat-table" }); rows.forEach(r => t.appendChild(r)); return t; };
    const details = (title, node, open) => {
      const d = h("details", { className: "pmore" });
      if (open) d.open = true;
      d.appendChild(h("summary", { className: "pmore-sum" }, title));
      const b = h("div", { className: "pmore-body" }); b.appendChild(node); d.appendChild(b);
      return d;
    };

    // ── ① サマリー帯 (一目で分かる主要成績) ──
    const medals = [
      ["優勝", st.rounds.champion, "gold"], ["準優勝", st.rounds.runnerup, "silver"],
      ["3位", st.rounds.best4, "bronze"], ["ベスト8", st.rounds.best8, ""],
    ].filter(m => m[1] > 0);
    const band = h("div", { className: "psum" });
    band.appendChild(h("div", { className: "psum-main" },
      h("div", { className: "psum-rate" },
        h("span", { className: "psum-rate-v" }, st.rate + "%"),
        h("span", { className: "psum-rate-k" }, "通算勝率")),
      h("div", { className: "psum-rec" }, st.wins + "勝 " + st.losses + "敗"),
      h("div", { className: "psum-wl", title: st.wins + "勝 / " + st.losses + "敗" },
        h("i", { className: "w", style: { flexGrow: String(st.wins || 0) } }),
        h("i", { className: "l", style: { flexGrow: String(st.losses || 0) } }))));
    const kvItem = (v, l) => h("div", { className: "psum-kv-i" }, h("b", {}, String(v)), h("span", {}, l));
    const kv = h("div", { className: "psum-kv" },
      kvItem(st.total, "試合"), kvItem(player.tournament_appearances?.total ?? st.tournaments.length, "出場大会"),
      ...(st.scored ? [kvItem(st.setRate + "%", "セット率")] : []));
    if (st.recent && st.recent.length) kv.appendChild(kvItem(st.recent.filter(r => r === "W").length + "/" + st.recent.length, "直近"));
    band.appendChild(kv);
    if (medals.length) band.appendChild(h("div", { className: "psum-medals" },
      ...medals.map(m => h("span", { className: "preach-chip " + (m[2] || "") }, m[0] + " " + m[1] + "回"))));
    wrap.appendChild(band);

    // ── ② 主要指標 (厳選タイル) ──
    const keyTiles = [
      tile(st.scored ? st.setRate + "%" : "記録なし", "セット取得率", st.scored ? st.setsWon + "-" + st.setsLost + "（" + st.scored + "試合）" : null, cmpPct(st.setRate, 50, true)),
      tile(st.scored ? Math.round(st.fullSet.total / st.scored * 100) + "%" : "記録なし", "接戦率", st.scored ? "フルセット " + st.fullSet.total + " / " + st.scored + " 試合" : null),
      tile(st.shutout.scoredWins ? st.shutout.winRate + "%" : "記録なし", "ストレート勝率", st.shutout.scoredWins ? st.shutout.w + " / " + st.shutout.scoredWins + " 勝" : null),
    ];
    if (st.recent10 && st.recent10.n > 0)
      keyTiles.push(tile(st.recent10.rate + "%", "直近" + st.recent10.n + "戦勝率", st.recent10.w + "勝 " + (st.recent10.n - st.recent10.w) + "敗"));
    if (st.fullSet.total)
      keyTiles.push(tile(st.fullSet.rate + "%", "フルセット勝率", st.fullSet.w + "-" + st.fullSet.l, cmpPct(st.fullSet.rate, 50, true)));
    if (st.points && st.points.games > 0)
      keyTiles.push(tile(st.points.rate + "%", "得点率", "1G平均 " + st.points.avgFor + "-" + st.points.avgAgainst));
    wrap.appendChild(h("div", { className: "pkey-tiles" }, ...keyTiles));

    // ── ③ 直近フォーム ──
    if (st.recent.length) {
      wrap.appendChild(h("div", { className: "pform" },
        h("span", { className: "pform-label" }, "直近 (新しい順)"),
        ...st.recent.map(r => h("span", { className: "pform-dot " + (r === "W" ? "win" : "lose") }, r === "W" ? "勝" : "敗"))));
    }

    // ── ④ 詳細スタッツ (折りたたみ) ──
    const moreTiles = [
      tile(st.avgWon ?? "記録なし", "平均取得セット", st.scored ? "ゲーム数のある " + st.scored + " 試合" : null),
      tile(st.avgLost ?? "記録なし", "平均失セット", st.scored ? "ゲーム数のある " + st.scored + " 試合" : null),
      tile(st.shutout.scoredLosses ? st.shutout.loseRate + "%" : "記録なし", "被ストレート率", st.shutout.scoredLosses ? st.shutout.l + " / " + st.shutout.scoredLosses + " 敗" : null),
      tile(String(st.streakLongest), "最多連勝", "現在 " + st.streakCurrent + " 連勝中"),
      tile(st.avgDur ? fmtDuration(st.avgDur) : "集計中", "平均対戦時間", st.durCount ? (st.durCount + " 試合") : "記録なし", (avg && st.avgDur) ? cmpDur(st.avgDur, avg.avgDurationSec) : null),
      tile(st.maxDur ? fmtDuration(st.maxDur) : "集計中", "最長の対戦", "呼出→結果入力"),
      tile(st.totalDur ? fmtDuration(st.totalDur) : "集計中", "総試合時間", st.durCount + " 試合の合計"),
    ];
    if (st.points && st.points.games > 0)
      moreTiles.push(tile((st.pointDiff > 0 ? "+" : "") + st.pointDiff, "得点デフ", "総得点−総失点"));
    if (st.deuce && st.deuce.n > 0)
      moreTiles.push(tile(st.deuce.rate + "%", "デュース勝率", st.deuce.w + " / " + st.deuce.n + " (10-10〜)"));
    if (st.finalGame && st.finalGame.n > 0)
      moreTiles.push(tile(st.finalGame.rate + "%", "ファイナルゲーム勝率", st.finalGame.w + " / " + st.finalGame.n + " 接戦"));
    if (st.seedBattle && st.seedBattle.killN > 0)
      moreTiles.push(tile(st.seedBattle.killRate + "%", "対格上 勝率", "格上撃破 " + st.seedBattle.killW + " / " + st.seedBattle.killN));
    if (st.seedBattle && st.seedBattle.upsetN > 0)
      moreTiles.push(tile(String(st.seedBattle.upsetL), "格下取りこぼし", "対格下 " + st.seedBattle.upsetN + " 戦"));
    wrap.appendChild(details("詳細スタッツ (" + moreTiles.length + "項目)", h("div", { className: "pstat-tiles" }, ...moreTiles)));

    // ── ⑤ 詳しい内訳 (折りたたみ: 種目別・大会別・対戦相手など) ──
    const more = h("div", {});
    const addSub = (title, node) => { more.appendChild(h("div", { className: "section-sub" }, title)); more.appendChild(node); };
    if (st.scoreDist && (st.scoreDist.win.length || st.scoreDist.lose.length)) {
      const distRow = (label, arr, cls) => h("div", { className: "pdist-row" },
        h("span", { className: "pdist-label " + cls }, label),
        h("span", { className: "pdist-chips" },
          arr.length ? arr.map(d => h("span", { className: "pdist-chip " + cls }, d.k + " ×" + d.n))
                     : h("span", { className: "pdist-none" }, "記録なし")));
      addSub("ゲームカウント分布", h("div", { className: "pdist" },
        distRow("勝ち", st.scoreDist.win, "w"), distRow("負け", st.scoreDist.lose, "l")));
    }
    if (st.rounds_wl && st.rounds_wl.length >= 2) addSub("ラウンド別 勝率（勝負強さ）", table(st.rounds_wl.map(r => rateRow(r.name, r))));
    if (st.events.length) addSub("種目別 勝率", table(st.events.map(e => rateRow(e.event, e))));
    if (st.tournaments.length) addSub("大会別成績", table(st.tournaments.slice(0, 12).map(t => rateRow(t.name + (t.date ? " (" + t.date + ")" : ""), t))));
    if (st.months.length >= 2) addSub("月別成績", table(st.months.slice(0, 12).map(m => rateRow(m.ym, m))));
    {
      const topB = (st.branches && st.branches[0]) || null;
      const topT = (st.oppTeams && st.oppTeams[0]) || null;
      if (topB || topT) {
        const rows = [];
        if (topB) rows.push(rateRow("支部: " + topB.name, topB));
        if (topT) rows.push(rateRow("所属: " + topT.name, topT));
        addSub("よく対戦する相手", table(rows));
      }
    }
    if (st.branches && st.branches.length) addSub("対 支部別 勝率", table(st.branches.slice(0, 16).map(b => rateRow(b.name, b))));
    if (st.h2h.length) addSub("対戦成績 (相手別・対戦数順)", table(st.h2h.slice(0, 10).map(o => rateRow(o.name, o))));
    if (more.children.length) wrap.appendChild(details("詳しい内訳（種目別・大会別・対戦相手など）", more));
    return wrap;
  }

  // ── Toast ──
  function toast(msg, type) {
    const el = document.createElement("div");
    el.className = "toast " + (type || "");
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.style.opacity = "0", 1800);
    setTimeout(() => el.remove(), 2100);
  }

  // ── 読み込み中スピナー (円タイプ・多重呼び出しはカウンタで管理) ──
  let _loadEl = null, _loadN = 0;
  function showLoading() {
    _loadN++;
    if (_loadEl || typeof document === "undefined") return;
    _loadEl = document.createElement("div");
    _loadEl.className = "tt-loading";
    _loadEl.innerHTML = '<div class="tt-spin" role="status" aria-label="読み込み中"></div>';
    document.body.appendChild(_loadEl);
  }
  function hideLoading() {
    _loadN = Math.max(0, _loadN - 1);
    if (_loadN === 0 && _loadEl) { _loadEl.remove(); _loadEl = null; }
  }

  // ── レーティングバッジ ──
  function ratingLabel(r) {
    r = r || 1500;
    if (r >= 1800) return "S";
    if (r >= 1600) return "A";
    if (r >= 1400) return "B";
    if (r >= 1200) return "C";
    return "D";
  }
  function ratingBadge(r) {
    r = r || 1500;
    const l = ratingLabel(r);
    return `<span class="rating-badge rating-${l}">${l} ${r}</span>`;
  }

  // ── ふりがな辞書（フロント側） ──
  const FD = {
    "佐藤":"さとう","鈴木":"すずき","高橋":"たかはし","田中":"たなか","伊藤":"いとう",
    "渡辺":"わたなべ","山本":"やまもと","中村":"なかむら","小林":"こばやし","加藤":"かとう",
    "吉田":"よしだ","山田":"やまだ","佐々木":"ささき","松本":"まつもと","井上":"いのうえ",
    "木村":"きむら","林":"はやし","斎藤":"さいとう","清水":"しみず","山口":"やまぐち",
    "森":"もり","阿部":"あべ","池田":"いけだ","橋本":"はしもと","山崎":"やまざき",
    "石川":"いしかわ","中島":"なかじま","前田":"まえだ","藤田":"ふじた","小川":"おがわ",
    "後藤":"ごとう","岡田":"おかだ","長谷川":"はせがわ","村上":"むらかみ","近藤":"こんどう",
    "石井":"いしい","遠藤":"えんどう","坂本":"さかもと","藤井":"ふじい","福田":"ふくだ",
    "西村":"にしむら","太田":"おおた","三浦":"みうら","藤原":"ふじわら","松田":"まつだ",
    "岡本":"おかもと","中川":"なかがわ","原田":"はらだ","小野":"おの","田村":"たむら",
    "竹内":"たけうち","金子":"かねこ","和田":"わだ","中山":"なかやま","石田":"いしだ",
    "上田":"うえだ","森田":"もりた","柴田":"しばた","酒井":"さかい","工藤":"くどう"
  };
  function lookupFurigana(name) {
    if (!name) return "";
    const n = String(name).replace(/\s+/g, "");
    if (FD[n]) return FD[n];
    for (let len = Math.min(4, n.length); len >= 1; len--) {
      if (FD[n.substring(0, len)]) return FD[n.substring(0, len)];
    }
    return "";
  }

  // ── ペースト解析（Excel/CSV/タブ区切り） ──
  function parsePaste(text) {
    const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
    if (!lines.length) return [];
    const sample = lines.slice(0, 3).join("");
    const delim = sample.includes("\t") ? "\t"
                : (sample.includes(",") && !sample.match(/^\d+,\d+$/)) ? ","
                : sample.includes("、") ? "、" : null;
    const out = [];
    lines.forEach(l => {
      const cols = delim ? l.split(delim).map(s => s.trim().replace(/^"|"$/g, ""))
                         : l.split(/\s+/);
      let name = cols[0], team = cols[1] || "", gender = "", cat = "";
      if (/^\d+$/.test(name) && cols.length > 1) {
        name = cols[1]; team = cols[2] || ""; gender = cols[3] || ""; cat = cols[4] || "";
      } else {
        gender = cols[2] || ""; cat = cols[3] || "";
      }
      if (!name || /^(名前|選手名|No|#|番号|氏名)/i.test(name)) return;
      const g = gender.includes("女") ? "female" : "male";
      const c = CATS.find(x => x.l === cat)?.v || "general";
      out.push({ name, team, gender: g, category: c });
    });
    return out;
  }

  // ── 日付フォーマット ──
  function fmtDate(d) {
    if (!d) return "";
    const date = new Date(d);
    if (isNaN(date.getTime())) return d;
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${y}年${m}月${dd}日`;
  }
  function fmtDateShort(d) {
    if (!d) return "";
    const date = new Date(d);
    if (isNaN(date.getTime())) return d;
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }

  // ── 自動更新 (ポーリング) ──
  function createPoller(fetchFn, intervalMs) {
    intervalMs = intervalMs || 4000;
    let lastTs = null;
    let timer = null;
    let onUpdate = null;
    let visHandler = null;
    async function tick() {
      // 背面タブ/画面ロック中は叩かない(会場200台の無駄ヒット削減)。前面復帰時に即tickで鮮度回復。
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const r = await fetch("/api/public/last-updated");
        const { t } = await r.json();
        if (t && t !== lastTs) {
          lastTs = t;
          if (onUpdate) onUpdate();
          else if (fetchFn) fetchFn();
        }
      } catch {}
    }
    return {
      start(cb) {
        onUpdate = cb || fetchFn;
        tick();
        timer = setInterval(tick, intervalMs);
        if (typeof document !== "undefined") {
          visHandler = () => { if (!document.hidden) tick(); };   // 前面復帰で即更新
          document.addEventListener("visibilitychange", visHandler);
        }
      },
      stop() {
        if (timer) clearInterval(timer); timer = null;
        if (visHandler) { document.removeEventListener("visibilitychange", visHandler); visHandler = null; }
      }
    };
  }

  // ── CSV出力 ──
  function csvText(rows) {
    return "\uFEFF" + rows.map(row => row.map(cell => {
      const raw = String(cell ?? "");
      const normalized = raw.normalize("NFKC");
      // CSVの引用符は区切りを守るだけ。文字列を保つ印は、Excelが取り除く半角の引用符にしない。
      const needsText = typeof cell !== "number" && (/^[\p{White_Space}\p{Cc}\p{Cf}']*[=+@-]/u.test(normalized)
        || /^[\t\r\n]/.test(normalized));
      return '"' + (needsText ? "\u2019" : "") + raw.replace(/"/g, '""') + '"';
    }).join(",")).join("\r\n");
  }
  function downloadCSV(filename, rows) {
    const blob = new Blob([csvText(rows)], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  function downloadJSON(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ── モーダル ──
  // 管理画面の各ヘッダーでリンク先と別タブの設定をそろえる。
  function associationLink() {
    const link = document.getElementById("associationSite")?.cloneNode(true);
    link?.removeAttribute("id");
    return link;
  }

  function openModal(title, bodyEl, footEl, opts) {
    opts = opts || {};
    const bg = h("div", { className: "modal-bg" });
    const previousFocus = document.activeElement;
    const dismiss = () => {
      if (opts.canDismiss && !opts.canDismiss()) return;
      bg.remove();
      if (opts.trapFocus && previousFocus?.isConnected) previousFocus.focus();
    };
    // a11y: ダイアログとして意味付け(role/aria-modal/ラベル)。tabindex=-1 で開いた直後に
    //       プログラム的フォーカスを当て、スクリーンリーダーがダイアログを認識できるようにする。
    const box = h("div", { className: "modal-box fi" + (opts.size === "lg" ? " modal-lg" : ""),
      role: "dialog", "aria-modal": "true", "aria-label": (typeof title === "string" && title) ? title : "ダイアログ", tabindex: "-1" });
    const head = h("div", { className: "modal-head" },
      h("div", { className: "modal-title" }, title),
      h("button", { className: "modal-close", "aria-label": "閉じる", onClick: dismiss, innerHTML: "×" })
    );
    if (document.documentElement.classList.contains("auth-gate")) {
      const site = associationLink();
      if (site) head.insertBefore(site, head.lastElementChild);
    }
    const body = h("div", { className: "modal-body" });
    if (bodyEl) body.appendChild(bodyEl);
    box.append(head, body);
    if (footEl) {
      const foot = h("div", { className: "modal-foot" });
      foot.appendChild(footEl);
      box.appendChild(foot);
    }
    bg.appendChild(box);
    bg.addEventListener("click", e => { if (e.target === bg) dismiss(); });
    if (opts.trapFocus) box.addEventListener("keydown", e => {
      if (e.key === "Escape") { e.preventDefault(); dismiss(); return; }
      if (e.key !== "Tab") return;
      const controls = Array.from(box.querySelectorAll("a[href], button, input, select, textarea, summary"))
        .filter(el => !el.disabled && !el.closest("[inert]") && el.getClientRects().length > 0);
      const index = controls.indexOf(document.activeElement);
      if (controls.length && (index < 0 || e.shiftKey && index === 0 || !e.shiftKey && index === controls.length - 1)) {
        e.preventDefault();
        controls[e.shiftKey ? controls.length - 1 : 0].focus();
      }
    });
    document.body.appendChild(bg);
    // 開いた直後にダイアログへフォーカス移動(キーボード/SR利用者がモーダル内から操作開始できる)。
    try { box.focus(); } catch (e) {}
    return bg;
  }

  // KTTA Platform ロゴ (インライン HTML)
  // size: "sm" | "md" (default md), inverse: ダーク背景用
  function logoHTML(opts) {
    opts = opts || {};
    const inv = opts.inverse ? " ktta-logo--inverse" : "";
    const link = opts.href !== undefined ? opts.href : null;
    const tag = opts.tag !== false;
    const tagText = opts.tagText || "KUSHIRO · TABLE TENNIS · ASSOCIATION";
    const el = (link != null ? "a" : "span");
    const linkAttr = link != null ? ` href="${link}"` : "";
    return `<${el} class="ktta-logo${inv}"${linkAttr}>
      <span class="ktta-logo-mark">K</span>
      <span class="ktta-logo-text">
        <span class="ktta-logo-name">KTTA Platform</span>
        ${tag ? `<span class="ktta-logo-tag">${tagText}</span>` : ""}
      </span>
    </${el}>`;
  }

  // ステータスバッジ HTML
  function statusBadge(status, opts) {
    opts = opts || {};
    const labels = {
      scheduled: "予定", preparation: "準備中",
      ongoing: "進行中", completed: "終了", cancelled: "中止"
    };
    const lbl = labels[status] || status || "予定";
    const cls = opts.block ? "status-block" : "badge";
    return `<span class="${cls} status-${status || "scheduled"}">${lbl}</span>`;
  }

  function _hslPair(hue, sat, light) {
    return {
      bg: `hsl(${hue}, ${sat}%, ${light}%)`,
      fg: `hsl(${hue}, ${Math.min(sat + 4, 78)}%, 32%)`,
    };
  }
  // 北海道の公式支部 (地名部分のみ)。表示は「地名+支部」。順序=色の割当順 (固定)
  const HOKKAIDO_BRANCHES = [
    "札幌", "函館", "旭川", "釧路", "十勝", "千歳", "苫小牧", "江別",
    "室蘭", "名寄", "根室", "後志", "滝川", "北見", "岩見沢", "留萌",
    "日高", "稚内", "紋別", "小樽", "深川", "網走", "富良野", "斜里",
    "釧根",   // 釧路+根室の広域(根釧→釧根 で正規化される値・KTTA実運用の支部)
  ];
  // 道外支部(北海道以外の46都府県。県/府/都を付けない素の名前で統一=normalizeShibuNameと整合)。
  // 道外から参加/転入した選手の支部選択に使う。並びは北から南(全国卓球の一般的な並び)。
  const DOUKAI_BRANCHES = [
    "青森", "岩手", "宮城", "秋田", "山形", "福島",
    "茨城", "栃木", "群馬", "埼玉", "千葉", "東京", "神奈川",
    "新潟", "富山", "石川", "福井", "山梨", "長野", "岐阜", "静岡", "愛知",
    "三重", "滋賀", "京都", "大阪", "兵庫", "奈良", "和歌山",
    "鳥取", "島根", "岡山", "広島", "山口",
    "徳島", "香川", "愛媛", "高知",
    "福岡", "佐賀", "長崎", "熊本", "大分", "宮崎", "鹿児島", "沖縄",
  ];
  const GRAY_BRANCH = { bg: "#f1f5f9", fg: "#64748b" };
  // 任意表記 → 公式の地名 (該当なければ null)。
  // 例: 札幌卓球連盟/函館卓球協会/根室管内卓球連盟/○○支部 → 地名
  function _branchBase(raw) {
    let s = String(raw == null ? "" : raw).trim();
    if (!s) return null;
    s = s.replace(/[\s　]+/g, "");
    // 末尾の語を順に剥がす
    let base = s
      .replace(/管内/g, "")
      .replace(/(卓球)?(協会|連盟|クラブ|協議会)$/g, "")
      .replace(/支部$/g, "")
      .trim();
    if (HOKKAIDO_BRANCHES.includes(base)) return base;
    // 道外(都府県)は末尾の 都/府/県/市 を落として【完全一致】のみ採用。
    // 前方一致に含めない=「宮城野(札幌の地名)→宮城」のような地名の誤爆を避けるため。
    const dgai = base.replace(/(都|府|県|市)$/g, "");
    if (DOUKAI_BRANCHES.includes(dgai)) return dgai;
    // 北海道支部の前方一致 (例: 「札幌市」「釧路地区」等)
    for (const b of HOKKAIDO_BRANCHES) { if (s.indexOf(b) === 0) return b; }
    return null;
  }
  // 表示用に正規化: 公式支部 → 「地名+支部」 / 対象外 → 元の文字列 / 空 → ""
  function normalizeBranch(raw) {
    const s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    const base = _branchBase(s);
    return base ? base + "支部" : s;
  }
  // 公式24支部のみに正規化 (#267)。公式支部なら "◯◯支部"、それ以外/空は "" を返す。
  // 支部別グルーピング用: 所属チーム名がそのまま支部扱いになる誤りを防ぐ
  // (normalizeBranch は非公式入力をそのまま返すため、グルーピングには使わない)。
  function officialBranch(raw) {
    const base = _branchBase(raw);
    return base ? base + "支部" : "";
  }
  // 候補一覧の所属名に登録支部の頭文字を添える。表示用の名前は名簿や選手DBへの保存に使わない。
  function playerTeamLabel(player) {
    const [initial] = String(player.branch || "").trim();
    return player.team_label || (player.team && initial ? initial + "：" + player.team : player.team || "");
  }
  // 支部名 → 色。道内24支部+道外46都府県に固定の異色、対象外/空はグレー。同名は常に同色。
  const ALL_BRANCHES = HOKKAIDO_BRANCHES.concat(DOUKAI_BRANCHES);
  function branchColor(raw) {
    const base = _branchBase(raw);
    if (base == null) return GRAY_BRANCH;
    const idx = ALL_BRANCHES.indexOf(base);   // 道内+道外の通し番号で色相を割り当て(道外もグレーにならない)
    const hue = Math.round(idx * 137.508) % 360; // 黄金角で必ず色相が離れる
    const sat = 64 + (idx % 3) * 6;   // 64/70/76
    const light = 90 + (idx % 2) * 3; // 90/93
    return _hslPair(hue, sat, light);
  }
  // 互換API: 名前集合 → name→色 Map (色は branchColor に委譲し全画面で一致)
  function branchColorMap(names) {
    const map = new Map();
    (names || []).forEach(n => {
      const s = String(n == null ? "" : n).trim();
      if (s && !map.has(s)) map.set(s, branchColor(s));
    });
    return map;
  }
  // 支部バッジ要素を生成 (h が必要)。表示は正規化名、色は branchColor。
  function branchBadge(raw, extraStyle, color) {
    const label = normalizeBranch(raw);
    if (!label) return null;
    const c = color || branchColor(raw);
    return h("span", { className: "branch-tag",
      style: Object.assign({ background: c.bg, color: c.fg }, extraStyle || {}) }, label);
  }
  // 支部に応じたヒーロー用グラデ(濃色)。対象外/未設定はトンマナの緑系。
  // 破壊的レビュー後の調整: 24支部を見分ける機能自体は残しつつ、彩度を落として
  // 「AIダッシュボードの原色グラデ」感を抑える(accentは旧85%→55%でdesign-core
  // の彩度80%未満規範内に。from/toも中彩度に)。
  function branchGradient(raw) {
    const base = _branchBase(raw);
    if (base == null) return { from: "#0f766e", to: "#134e4a", accent: "#5eead4", hue: 172, official: false };
    const idx = HOKKAIDO_BRANCHES.indexOf(base);
    const hue = Math.round(idx * 137.508) % 360;
    return {
      from: "hsl(" + hue + ", 32%, 46%)",
      to: "hsl(" + ((hue + 26) % 360) + ", 38%, 28%)",
      accent: "hsl(" + hue + ", 55%, 66%)",
      hue, official: true,
    };
  }
  // ヒーロー背景の CSS 文字列 (放射ハイライト + 斜めグラデの2層)。要素に inline 適用。
  function branchHeroBg(raw) {
    const g = branchGradient(raw);
    // 3層: 斜めの薄いライン模様(アーキテクチャ感) + 放射ハイライト + 斜めグラデ。文字可読性のため模様は5%以下。
    return "repeating-linear-gradient(135deg, rgba(255,255,255,.05) 0 2px, rgba(255,255,255,0) 2px 22px), "
      + "radial-gradient(125% 145% at 86% -12%, rgba(255,255,255,.22), rgba(255,255,255,0) 55%), "
      + "linear-gradient(135deg, " + g.from + " 0%, " + g.to + " 100%)";
  }

  // 種目 → 色。性別×形式のキーワードで直感的な基本色を割り当て、
  // 同カテゴリ内の細分(年齢別など)は名前ハッシュで少しずらして識別性を確保。
  // 例: 男子S=青 / 女子S=赤 / 男子D=緑 / 女子D=黄 / 混合=紫 / 団体=ティール。
  // 返り値: { hue, bg(濃・白文字想定), fg, border, soft(淡背景) }
  function eventColor(event) {
    const e = String(event == null ? "" : event);
    const hasW = /女|レディース|ガール/.test(e);
    const hasM = /男|メンズ|ボーイ/.test(e);
    const isMix = /混合|ミックス|MIX/i.test(e);
    const isTeam = /団体|チーム/.test(e);
    const isDbl = /ダブルス|複|ペア/.test(e);
    let hue;
    if (isMix) hue = 288;            // 紫
    else if (isTeam) hue = 172;      // ティール
    else if (hasW && isDbl) hue = 46;  // 女子D 黄
    else if (hasW) hue = 352;        // 女子S 赤
    else if (hasM && isDbl) hue = 142; // 男子D 緑
    else if (hasM) hue = 214;        // 男子S 青
    else hue = null;
    // 名前ハッシュ(既知パターンの同系統ゆらぎ用。未知種目のランダム色相生成には使わない)
    let hsh = 0; for (let i = 0; i < e.length; i++) hsh = (hsh * 131 + e.charCodeAt(i)) >>> 0;
    // 破壊的レビューで発覚: 旧実装はキーワード未一致の種目名(壮年/ジュニア/小学生等の自由入力)に
    // hue=hsh%360 で0-360度の完全ランダム色相を割り当てており、「壮年」と「ジュニア」が
    // 同じ濁った黄土色になる等、色分けの目的自体が機能不全を起こしていた。
    // 未知種目は彩度を大きく落としたニュートラルなスレートグレーに固定し、区別は
    // バッジのテキストラベルで行う(色数の上限を6系統+ニュートラル1に固定)。
    if (hue == null) {
      return { hue: 220, bg: "hsl(220, 12%, 46%)", fg: "#ffffff",
        border: "hsl(220, 12%, 34%)", soft: "hsl(220, 12%, 94%)" };
    }
    hue = (hue + (hsh % 18) - 9 + 360) % 360; // ±9°のゆらぎで同系統を区別
    const yellowish = hue >= 40 && hue <= 80;     // 黄〜黄緑は白文字だと見えにくい
    return {
      hue,
      bg: `hsl(${hue}, 70%, ${yellowish ? 50 : 46}%)`,
      fg: yellowish ? "#1c1917" : "#ffffff",
      border: `hsl(${hue}, 66%, 38%)`,
      soft: `hsl(${hue}, 72%, 94%)`,
    };
  }
  // 種目バッジ要素 (h が必要)
  function eventBadge(event, extraStyle) {
    const label = String(event == null ? "" : event).trim();
    if (!label) return null;
    const c = eventColor(label);
    return h("span", { className: "event-tag",
      style: Object.assign({ background: c.bg, color: c.fg }, extraStyle || {}) }, label);
  }

  // ── 団体戦(tie)フォーマット解析 (admin/viewer 共通) ──
  // 入力例: "S,S,D,S,S" / "単 複 単" / "5"(=5試合) / ""(空)
  // 戻り値: { slots:[{key,type,label}], count, threshold(過半数) }
  function parseTieFormat(format) {
    const raw = String(format == null ? "" : format).trim();
    // 数字だけ → N試合(汎用ラベル)
    if (/^\d+$/.test(raw)) {
      const n = Math.max(1, Math.min(99, parseInt(raw, 10)));
      const slots = [];
      for (let i = 1; i <= n; i++) slots.push({ key: "M" + i, type: "G", label: "第" + i + "試合" });
      return { slots, count: n, threshold: Math.floor(n / 2) + 1 };
    }
    const toks = raw.split(/[\s,、，･・\/]+/).filter(Boolean);
    if (!toks.length) return { slots: [], count: 0, threshold: 0 };
    let s = 0, d = 0, g = 0;
    const slots = toks.slice(0, 30).map(t => {
      if (/^(s|単|シングルス?)$/i.test(t)) { s++; return { key: "S" + s, type: "S", label: "第" + s + "S" }; }
      if (/^(d|複|ダブルス?|ミックス|混合)$/i.test(t)) { d++; return { key: "D" + d, type: "D", label: "第" + d + "D" }; }
      g++; return { key: "M" + g, type: "G", label: t || ("第" + g + "試合") };
    });
    return { slots, count: slots.length, threshold: Math.floor(slots.length / 2) + 1 };
  }
  // tie の各試合結果(winner: "home"|"away"|"")から home/away の勝ち数を数える
  function tieScore(results) {
    let home = 0, away = 0;
    (results || []).forEach(r => {
      if (r && r.winner === "home") home++;
      else if (r && r.winner === "away") away++;
    });
    return { home, away };
  }
  // tie の各個別試合(slots)から、セット数・得点・勝敗を導出(db.summarizeTie と同ロジック)。
  // games([[home,away]…] 各セット得点)優先 → home_sets/away_sets → score:"a-b" → winner のみ。
  // 団体リーグの セット率・得点率 を算出する土台。
  function summarizeTie(slots) {
    const arr = Array.isArray(slots) ? slots : [];
    let hw = 0, aw = 0, hs = 0, as = 0, hp = 0, ap = 0;
    const out = arr.map(s => {
      let sh = 0, sa = 0, ph = 0, pa = 0;
      const games = Array.isArray(s.games) ? s.games.filter(g => Array.isArray(g) && g.length === 2) : [];
      if (games.length) {
        games.forEach(g => { const h = parseInt(g[0]) || 0, a = parseInt(g[1]) || 0; ph += h; pa += a; if (h > a) sh++; else if (a > h) sa++; });
      } else if (s.home_sets != null || s.away_sets != null) {
        sh = parseInt(s.home_sets) || 0; sa = parseInt(s.away_sets) || 0;
      } else if (typeof s.score === "string" && /^\d+\s*[-－]\s*\d+$/.test(s.score)) {
        const p = s.score.split(/[-－]/); sh = parseInt(p[0]) || 0; sa = parseInt(p[1]) || 0;
      }
      let w = (s.winner === "home" || s.winner === "away") ? s.winner : (sh > sa ? "home" : sa > sh ? "away" : "");
      if (w === "home") hw++; else if (w === "away") aw++;
      hs += sh; as += sa; hp += ph; ap += pa;
      return Object.assign({}, s, { home_sets: sh, away_sets: sa, home_pts: ph, away_pts: pa, winner: w });
    });
    return { slots: out, home_wins: hw, away_wins: aw, home_sets: hs, away_sets: as, home_pts: hp, away_pts: ap,
      winner: hw > aw ? "home" : aw > hw ? "away" : "" };
  }

  // 団体リーグの星取表(交差表)CSSを1度だけ注入。色は CSS 変数でテーマ可(viewer=丹頂/admin=寒色)。
  function ensureLeagueCSS() {
    if (typeof document === "undefined" || document.getElementById("tt-league-css")) return;
    const st = document.createElement("style");
    st.id = "tt-league-css";
    st.textContent =
      ".lg-block{margin:10px 0}.lg-block-title{font-weight:800;font-size:14px;margin:6px 0;letter-spacing:.04em}" +
      ".lg-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}" +
      ".lg-table{border-collapse:collapse;font-size:13px;min-width:100%;background:var(--lg-bg,#fff)}" +
      ".lg-table th,.lg-table td{border:1px solid var(--lg-line,#e5e7eb);padding:5px 8px;text-align:center;white-space:nowrap}" +
      ".lg-table thead th{background:var(--lg-head,#f1f5f9);font-weight:700;font-size:12px}" +
      ".lg-table .lg-team{text-align:left;font-weight:700;max-width:160px;overflow:hidden;text-overflow:ellipsis}" +
      ".lg-table .lg-rank{font-weight:800;background:var(--lg-head,#f1f5f9)}" +
      ".lg-table .lg-self{background:var(--lg-self,#e5e7eb);color:#9ca3af}" +
      ".lg-table .lg-win{color:var(--lg-win,#15803d);font-weight:800}" +
      ".lg-table .lg-lose{color:var(--lg-lose,#b91c1c)}" +
      ".lg-table .lg-pending{color:#cbd5e1}.lg-table .lg-wl{font-weight:800}" +
      ".lg-table .lg-live{color:#c01526;font-weight:800;font-size:11.5px}" +
      ".lg-note{margin-top:5px}";
    document.head.appendChild(st);
  }
  // 1ブロック分の「星取表＋順位(勝敗/セット率/得点率)」要素を生成。観客にも分かる交差表。
  // standings: その block の順位配列, matches: そのblockの対戦結果(getLeagueMatchResults相当)。
  function leagueTableEl(blockLabel, standings, matches, opts) {
    ensureLeagueCSS();
    opts = opts || {};
    const teams = (standings || []).slice();
    const byPair = {};
    (matches || []).forEach(mm => { byPair[mm.p1_id + "|" + mm.p2_id] = mm; });
    const cellFor = (rowId, colId) => {
      let mm = byPair[rowId + "|" + colId], rowIsP1 = true;
      if (!mm) { mm = byPair[colId + "|" + rowId]; rowIsP1 = false; }
      if (!mm) return { txt: "", cls: "lg-empty" };
      if (!mm.done) {
        // 進行中(コート上)は丹頂で明示。セットカウント速報が届いていれば途中経過も出す
        // (行チーム視点に並べ替え)。確定表記(○/●+数字)とは別クラス=Excel出力の定義には影響しない。
        if (mm.status === "on_table") {
          const lv = mm.live && (mm.live.s1 || mm.live.s2) ? mm.live : null;
          const a = lv ? (rowIsP1 ? lv.s1 : lv.s2) : null;
          const b = lv ? (rowIsP1 ? lv.s2 : lv.s1) : null;
          return { txt: lv ? "●" + a + "-" + b : "●試合中", cls: "lg-live", title: "試合中(途中経過)" };
        }
        return { txt: "・", cls: "lg-pending" };
      }
      const rw = rowIsP1 ? mm.p1_wins : mm.p2_wins, cw = rowIsP1 ? mm.p2_wins : mm.p1_wins;
      const won = mm.winner === (rowIsP1 ? "p1" : "p2");
      return { txt: (won ? "○" : "●") + rw + "-" + cw, cls: won ? "lg-win" : "lg-lose" };
    };
    // 率の表示は生カウントから出し分け: 失0かつ取得>0=∞、0-0(データ無し/未消化)=-、それ以外=比。
    const fmtRate = (won, lost) => lost === 0 ? (won === 0 ? "-" : "∞") : (Math.round((won / lost) * 100) / 100).toFixed(2);
    const wrap = h("div", { className: "lg-block" });
    if (blockLabel) wrap.appendChild(h("div", { className: "lg-block-title" }, (opts.titlePrefix || "予選リーグ ") + blockLabel + "ブロック"));
    const tbl = h("table", { className: "lg-table" });
    const hd = h("tr", {}, h("th", {}, "順"), h("th", { className: "lg-team" }, "チーム"));
    teams.forEach((t, i) => hd.appendChild(h("th", { title: t.team_name }, String(i + 1))));
    hd.appendChild(h("th", {}, "勝-敗")); hd.appendChild(h("th", {}, "セット率")); hd.appendChild(h("th", {}, "得点率"));
    tbl.appendChild(h("thead", {}, hd));
    const tb = h("tbody", {});
    teams.forEach((t, ri) => {
      const tr = h("tr", {},
        h("td", { className: "lg-rank" }, String(t.rank) + (t.tiebreak ? "*" : "")),
        h("td", { className: "lg-team", title: t.team_name }, (ri + 1) + ". " + t.team_name));
      teams.forEach((c, ci) => {
        if (ci === ri) { tr.appendChild(h("td", { className: "lg-self" }, "")); return; }
        const cell = cellFor(t.entrant_id, c.entrant_id);
        tr.appendChild(h("td", { className: "lg-cell " + cell.cls, title: cell.title || "" }, cell.txt));
      });
      tr.appendChild(h("td", { className: "lg-wl" }, t.wins + "-" + t.losses + (t.draws ? "-" + t.draws : "")));
      tr.appendChild(h("td", { title: "取得" + t.sets_won + " / 失" + t.sets_lost }, fmtRate(t.sets_won, t.sets_lost)));
      tr.appendChild(h("td", { title: "取得" + t.pts_won + " / 失" + t.pts_lost }, fmtRate(t.pts_won, t.pts_lost)));
      tb.appendChild(tr);
    });
    tbl.appendChild(tb);
    wrap.appendChild(h("div", { className: "lg-scroll" }, tbl));
    wrap.appendChild(h("div", { className: "lg-note text-xs text-sub" },
      "○/●＝勝敗、数字＝取得試合数。" + (teams.some(t => t.tiebreak) ? " ＊＝勝敗・セット率・得点率が同率(順位は抽選)。" : "")));
    return wrap;
  }

  // trig の開閉シェブロンを DOM API で生成(innerHTML不使用)。
  function _tselChevIcon() {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "tsel-chev"); svg.setAttribute("viewBox", "0 0 20 20"); svg.setAttribute("fill", "none");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", "M5 8l5 5 5-5");
    path.setAttribute("stroke", "currentColor"); path.setAttribute("stroke-width", "1.8");
    path.setAttribute("stroke-linecap", "round"); path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    return svg;
  }
  // 大会選択ドロップダウンのカスタムUI化(見本承認案2: カード/チップ型)。
  // ネイティブ<select>はsr-only化してvalue/changeベースの既存ロジックと完全互換を保ちつつ、
  // trigger+メニュー(進行中パルスドット付き)を自前描画する。options/valueが変わるたびに
  // 呼び直す想定で冪等(2回目以降はラッパーを使い回し中身だけ再構築)。
  // opts: { accent, accentBg, dark }
  function mountTournamentSelect(selectEl, opts) {
    if (!selectEl) return;
    opts = opts || {};
    const statusLabelMap = { ongoing: "進行中", preparation: "準備中", scheduled: "予定", completed: "終了", cancelled: "中止" };
    let wrap = selectEl._tselWrap;
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = "tsel" + (opts.dark ? " on-dark" : "");
      if (opts.accent) wrap.style.setProperty("--tsel-accent", opts.accent);
      if (opts.accentBg) wrap.style.setProperty("--tsel-accent-bg", opts.accentBg);
      selectEl.parentNode.insertBefore(wrap, selectEl);
      selectEl.classList.add("tsel-native");
      selectEl.tabIndex = -1;
      wrap.appendChild(selectEl);
      const trig = document.createElement("button");
      trig.type = "button";
      trig.className = "tsel-trig";
      trig.setAttribute("aria-haspopup", "listbox");
      trig.setAttribute("aria-expanded", "false");
      const menu = document.createElement("div");
      menu.className = "tsel-menu";
      menu.setAttribute("role", "listbox");
      wrap.appendChild(trig);
      wrap.appendChild(menu);
      selectEl._tselWrap = wrap;
      wrap._trig = trig;
      wrap._menu = menu;

      const closeMenu = () => { wrap.classList.remove("open"); trig.setAttribute("aria-expanded", "false"); };
      const moveActive = (dir) => {
        const items = [...menu.querySelectorAll(".tsel-opt")];
        if (!items.length) return;
        let idx = items.findIndex(it => it.classList.contains("active"));
        idx = (idx + dir + items.length) % items.length;
        items.forEach(it => it.classList.remove("active"));
        items[idx].classList.add("active");
        items[idx].scrollIntoView({ block: "nearest" });
      };
      const openMenu = () => {
        wrap.classList.add("open"); trig.setAttribute("aria-expanded", "true");
        const items = [...menu.querySelectorAll(".tsel-opt")];
        items.forEach(it => it.classList.remove("active"));
        const cur = items.find(it => it.dataset.value === selectEl.value) || items[0];
        if (cur) { cur.classList.add("active"); cur.scrollIntoView({ block: "nearest" }); }
      };
      trig.addEventListener("click", () => {
        if (wrap.classList.contains("open")) closeMenu(); else openMenu();
      });
      trig.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (!wrap.classList.contains("open")) openMenu(); else moveActive(1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          if (!wrap.classList.contains("open")) openMenu(); else moveActive(-1);
        } else if (e.key === "Escape") { closeMenu(); }
      });
      menu.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") { e.preventDefault(); moveActive(1); }
        else if (e.key === "ArrowUp") { e.preventDefault(); moveActive(-1); }
        else if (e.key === "Enter") {
          e.preventDefault();
          const active = menu.querySelector(".tsel-opt.active");
          if (active) active.click();
        } else if (e.key === "Escape") { closeMenu(); trig.focus(); }
      });
      document.addEventListener("click", (e) => { if (!wrap.contains(e.target)) closeMenu(); });
      wrap._close = closeMenu;
    }
    // 中身を再構築(options変化・value変化のたびに呼ばれる想定)
    const trig = wrap._trig, menu = wrap._menu;
    menu.innerHTML = "";
    [...selectEl.options].forEach(o => {
      if (o.value === "") return;
      const status = o.dataset.status || "";
      const dateTxt = o.dataset.date || "";
      const name = o.dataset.name || o.textContent;
      const item = document.createElement("div");
      item.className = "tsel-opt";
      item.setAttribute("role", "option");
      item.dataset.value = o.value;
      item.setAttribute("aria-selected", String(o.value === selectEl.value));
      const dot = document.createElement("span");
      dot.className = "tsel-odot " + (status === "ongoing" ? "on" : status === "preparation" ? "prep" : "");
      const ot = document.createElement("span");
      ot.className = "tsel-ot";
      const nm = document.createElement("span"); nm.className = "tsel-oname"; nm.textContent = name;
      ot.appendChild(nm);
      if (dateTxt || status) {
        const od = document.createElement("span"); od.className = "tsel-odate";
        od.textContent = (statusLabelMap[status] || "") + (statusLabelMap[status] && dateTxt ? " ・ " : "") + dateTxt;
        ot.appendChild(od);
      }
      item.appendChild(dot); item.appendChild(ot);
      item.addEventListener("mouseenter", () => {
        menu.querySelectorAll(".tsel-opt").forEach(i => i.classList.remove("active"));
        item.classList.add("active");
      });
      item.addEventListener("click", () => {
        selectEl.value = o.value;
        selectEl.dispatchEvent(new Event("change", { bubbles: true }));
        wrap.classList.remove("open");
        trig.setAttribute("aria-expanded", "false");
        trig.focus();
        mountTournamentSelect(selectEl, opts);
      });
      menu.appendChild(item);
    });
    const cur = selectEl.options[selectEl.selectedIndex];
    while (trig.firstChild) trig.removeChild(trig.firstChild);
    if (!cur || cur.value === "") {
      const ph = document.createElement("span");
      ph.className = "tsel-placeholder";
      ph.textContent = cur ? cur.textContent : "大会を選択";
      trig.appendChild(ph);
    } else {
      const status = cur.dataset.status || "";
      const dateTxt = cur.dataset.date || "";
      const name = cur.dataset.name || cur.textContent;
      const badge = document.createElement("span");
      badge.className = "tsel-badge " + (status === "ongoing" ? "on" : "");
      const tx = document.createElement("span"); tx.className = "tsel-tx";
      const nm = document.createElement("span"); nm.className = "tsel-name"; nm.textContent = name;
      tx.appendChild(nm);
      if (dateTxt || status) {
        const meta = document.createElement("span"); meta.className = "tsel-meta";
        meta.textContent = (statusLabelMap[status] || "") + (statusLabelMap[status] && dateTxt ? " ・ " : "") + dateTxt;
        tx.appendChild(meta);
      }
      trig.appendChild(badge); trig.appendChild(tx);
    }
    const chevWrap = document.createElement("span"); chevWrap.className = "tsel-chev-wrap";
    chevWrap.appendChild(_tselChevIcon());
    trig.appendChild(chevWrap);
  }

  // Export
  global.TT = {
    GENDERS, CATS, EV_TYPES, ROUNDS, PLACES,
    parseTieFormat, tieScore, summarizeTie, leagueTableEl,
    h, esc, clear, api, toast, showLoading, hideLoading, associationLink,
    ratingLabel, ratingBadge,
    lookupFurigana, parsePaste,
    fmtDate, fmtDateShort, fmtDuration, fmtScore, computePlayerStats, playerStatsSection,
    serverNow, elapsedMinSince, fmtElapsedClock, startElapsedTicker,
    createPoller, csvText, downloadCSV, downloadJSON, openModal,
    logoHTML, statusBadge,
    HOKKAIDO_BRANCHES, DOUKAI_BRANCHES, normalizeBranch, officialBranch, branchColor, branchColorMap, branchBadge, playerTeamLabel,
    branchGradient, branchHeroBg,
    eventColor, eventBadge, catLabel,
    mountTournamentSelect,
  };
})(window);
