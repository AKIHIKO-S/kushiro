// 公開申込フォームの利用状況を記録する。氏名・連絡先など、入力値を計測に送らない。
const ENTRY_ANALYTICS_RELAY = "https://www.kushirotta.jp/entry-metrics.html";
const ENTRY_ANALYTICS_ORIGIN = "https://ktta.kushirotta.jp";

function connectEntryAnalytics(url, form, tournamentId) {
  if (!url || navigator.globalPrivacyControl === true || navigator.doNotTrack === "1") return null;
  const target = new URL(url).origin;
  const publicId = typeof tournamentId === "string" && tournamentId.length > 0 && tournamentId.length <= 100 &&
    !/[^a-z0-9_-]/i.test(tournamentId) && tournamentId.toLowerCase() !== "status"
    ? tournamentId : null;
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.title = "アクセス計測";
  frame.tabIndex = -1;
  frame.referrerPolicy = "no-referrer";
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
  frame.src = url;
  const queue = ["ktta_entry_view"];
  let ready = false, sendsTournamentId = false, started = false, completed = false;
  const flush = () => {
    if (!ready || !frame.contentWindow) return;
    for (const event of queue.splice(0)) {
      frame.contentWindow.postMessage(sendsTournamentId ? { event, tournament_id: publicId } : event, target);
    }
  };
  function receive(event) {
    if (event.origin !== target || event.source !== frame.contentWindow) return;
    if (event.data !== "ktta_entry_ready" && event.data !== "ktta_entry_ready_v2") return;
    // 協会サイトと個別に配備しても、旧版の中継で計測を続ける。
    sendsTournamentId = event.data === "ktta_entry_ready_v2" && publicId !== null;
    ready = true;
    window.removeEventListener("message", receive);
    flush();
  }
  window.addEventListener("message", receive);
  document.body.append(frame);
  const start = () => {
    if (started) return;
    started = true;
    if (queue.length < 12) queue.push("ktta_entry_start");
    flush();
  };
  form.addEventListener("input", event => {
    if (event.isTrusted && event.target.matches("input:not([type=hidden]),select,textarea")) start();
  });
  return {
    start,
    complete() {
      if (completed) return;
      completed = true;
      if (queue.length < 12) queue.push("ktta_entry_complete");
      flush();
    },
    reset() { started = completed = false; },
  };
}

module.exports = { ENTRY_ANALYTICS_RELAY, ENTRY_ANALYTICS_ORIGIN, connectEntryAnalytics };
