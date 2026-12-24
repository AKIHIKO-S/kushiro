// 観戦試演の入口。試演用ホストの要求を専用サービスに転送し、応答を試演のドメインで返す。
const ORIGIN = "https://ktta.kushirotta.jp/__ktta_spectator_trial/";
export default {
  async fetch(request, env) {
    const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };
    const url = new URL(request.url);
    if (url.hostname !== env.TRIAL_HOST || request.cf?.country !== "JP") return new Response("このトライアルは日本国内からご覧ください。", { status: 403, headers });
    if (!env.TRIAL_GATEWAY_KEY) return new Response("準備中です。", { status: 503, headers });
    if (/%(?:2e|2f|5c|25|00)/i.test(url.pathname) || url.pathname.includes("\\")) return new Response("不正なアドレスです。", { status: 400, headers });
    // URLを基底に解決すると先頭の / で専用経路が外れるため、検査済みのパスを連結する。
    const upstreamUrl = ORIGIN + url.pathname.slice(1) + url.search;
    const forwarded = new Request(upstreamUrl, request);
    forwarded.headers.delete("Host");
    forwarded.headers.set("X-KTTA-Trial-Gateway", env.TRIAL_GATEWAY_KEY);
    forwarded.headers.set("X-KTTA-Trial-Client-IP", request.headers.get("CF-Connecting-IP") || "127.0.0.1");
    let upstream;
    try { upstream = await fetch(forwarded, { redirect: "manual", cf: { cacheTtl: 0, cacheEverything: false } }); }
    catch (_) { return new Response("ただいま接続を確認しています。しばらくして再読み込みしてください。", { status: 502, headers }); }
    const out = new Headers(upstream.headers);
    out.set("Cache-Control", "no-store"); out.set("X-Robots-Tag", "noindex, nofollow");
    out.delete("X-KTTA-Trial-Gateway");
    const location = out.get("Location");
    if (location) {
      const target = new URL(location, url.origin);
      const origin = new URL(ORIGIN);
      if (target.origin === origin.origin && target.pathname.startsWith(origin.pathname)) {
        out.set("Location", url.origin + "/" + target.pathname.slice(origin.pathname.length) + target.search);
      } else if (target.origin !== url.origin) {
        return new Response("移動先を確認できませんでした。", { status: 502, headers });
      }
    }
    // SSEと大きな静的ファイルをバッファに貯めず、そのまま流す。
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
  },
};
