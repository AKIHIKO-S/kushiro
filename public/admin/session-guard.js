// 管理画面だけで読み込む。ログインが切れた状態の 401 を一か所で受けて、ログイン画面を出す。
// 公開画面・審判・監督のページはこのファイルを読まないので、影響しない。
(function (root) {
  "use strict";

  const EXPIRED = "ログインの有効期限が切れました。ログインし直してください";
  // 鍵やコードの入力そのものの 401(打ち間違い)と、運営ログイン以外で使う API は対象外
  const SKIP = /^\/api\/(auth|public|applicant|coach|referee)(\/|$)/i;

  // deps: { win, api, onExpired(reason) } — テストから差し替えられるようにしている
  function create(deps) {
    const win = deps.win, api = deps.api;
    const rawFetch = win.fetch.bind(win);
    let checking = null;
    let expired = false;

    const pathOf = (input) => {
      try {
        const u = new URL(typeof input === "string" ? input : (input.url || String(input)), win.location.href);
        return u.origin === win.location.origin ? u.pathname : "";
      } catch (_) { return ""; }
    };

    // 401 は「権限が足りない」「別の鍵が要る」でも返るので、セッションを問い合わせて本当に切れたかを確かめる
    async function sessionLost() {
      try {
        const r = await rawFetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" });
        if (!r.ok) return false;
        const j = await r.json();
        return !(j && (j.principal_type === "admin" || j.principal_type === "owner"));
      } catch (_) { return false; }   // 通信できないときは判断しない
    }

    function expire(reason) {
      expired = true;
      api.adminKey = "";   // 以後の画面は未ログインとして扱う。同じ通知を繰り返さない
      deps.onExpired(reason || EXPIRED);
    }

    async function guarded(input, init) {
      const res = await rawFetch(input, init);
      if (res.status !== 401) return res;
      const path = pathOf(input);
      if (!/^\/api\//i.test(path) || SKIP.test(path)) return res;
      if (api.adminKey && !expired) {
        checking = checking || sessionLost().then((lost) => { if (lost && api.adminKey) expire(); return lost; })
          .finally(() => { checking = null; });
        if (!(await checking) && !expired) return res;
      } else if (expired) {
        deps.onExpired(EXPIRED, true);   // 切れたあとの操作。ログイン画面を閉じていたら出し直す
      }
      // もともと未ログイン(最初の案内画面)なら、画面は変えずに文だけ差し替える
      // サーバーの内部向けの文言は出さず、利用者向けの文にする(応答コードは 401 のまま)
      return new win.Response(JSON.stringify({ error: EXPIRED }), { status: 401, headers: { "Content-Type": "application/json" } });
    }

    return {
      install() { win.fetch = guarded; api.keepOn401 = true; return this; },
      fetch: guarded,
      expire,
      get expired() { return expired; },
      restore() { expired = false; },
    };
  }

  // ── ここから画面側 ──
  // 入力中の内容があるかを判定する。あるときは何も閉じず、ログイン画面を上に重ねる。
  function watchInput(doc) {
    const touched = new Set();
    const note = (e) => {
      const el = e.target;
      if (!el || !el.matches || !el.matches("input, textarea, select, [contenteditable='true']")) return;
      if (el.type === "search" || el.closest(".operator-auth-field, [data-login-form]")) return;
      touched.add(el);
    };
    doc.addEventListener("input", note, true);
    doc.addEventListener("change", note, true);
    const overlayOpen = () => !!doc.querySelector(".modal-bg, .ed-sheet");
    return {
      hasUnsaved() {
        return Array.from(touched).some((el) => {
          if (!el.isConnected) return false;
          // 選んだファイル(取り込み・復元のプレビュー)は、入力欄が隠れていても失う内容がある
          if (el.type === "file") return overlayOpen() || el.getClientRects().length > 0;
          if (el.getClientRects().length === 0) return false;
          if (el.type === "checkbox" || el.type === "radio") return el.checked !== el.defaultChecked;
          if (el.tagName === "SELECT") return Array.from(el.options).some((o) => o.selected !== o.defaultSelected);
          if (el.isContentEditable) return true;
          return el.value !== el.defaultValue;
        });
      },
      clear() { touched.clear(); },
    };
  }

  root.AdminSessionGuard = { create, watchInput, EXPIRED };
})(typeof window !== "undefined" ? window : globalThis);
