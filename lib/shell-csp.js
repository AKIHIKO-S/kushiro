const { createHash } = require("node:crypto");

const hash = value => "'sha256-" + createHash("sha256").update(value.replace(/\r\n?/g, "\n")).digest("base64") + "'";
// 管理画面のBlob帳票は親のCSPを引き継ぐ。可変の大会データではなく固定の操作コードだけを許可。
const printHashes = [
  "'sha256-3bBbqtY3z1yUgwuL/u+wG4CnjpnGTojXCfzNu6V/9Mo='", // 出場名簿
  "'sha256-6oq5Age+tPahJLQKMPA/a1N6i4lBrYHat0Hy7tmphmo='", // 受付名簿
  "'sha256-QQgFTD8vZHQ1UPbnCJ7UIZ5oDKpvWyr2migI4R0PqZM='", // 領収書
];
const printEvents = [
  "window.print()", "window.close()", "pickEv(this.dataset.ev,this)", "toggleDup(this)",
  "pickGender('all',this)", "pickGender('male',this)", "pickGender('female',this)", "setSort('no',this)", "setSort('furi',this)",
  "this.style.display='none'", "this.outerHTML='<span class=no-seal>印</span>'",
  "document.getElementById('pgsize').textContent='@page{size:'+this.value+' landscape;margin:8mm}';" +
    "document.getElementById('bignote').style.display=(this.value==='A2'||this.value==='A1')?'block':'none';",
];
const handlers = new Map([
  ["admin/index.html", printEvents],
  ["admin/historical-results.html", []],
  ["admin/kushiro.html", []],
  ["viewer/index.html", ["V.goBack();return false", "window.print()"]], // 監督の結果帳票の印刷を含む
  ["viewer/live/index.html", ["LV.selectTournament(this.value)", "LV.toggleBigscreen()", "LV.toggleFullscreen()", "LV.showShareDialog()", "LV.exitBigscreen()"]],
]);

function contentSecurityPolicy(scripts = "script-src 'self' 'unsafe-inline'") {
  return ["default-src 'self'", scripts, "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    "img-src 'self' data: blob:", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'self'"].join("; ");
}

// 入力は上記4枚の配布HTMLだけ。API応答・帳票・リクエストから生成したHTMLを渡さない。
function shellCsp(file, html) {
  let attrs = handlers.get(file);
  if (attrs === undefined) throw new Error("対象外の画面です");
  const scripts = Array.from(html.matchAll(/^[ \t]*<script>([\s\S]*?)<\/script>/gm), m => hash(m[1]));
  if (file === "admin/index.html") {
    scripts.push(...printHashes);
    // 管理画面に同梱したボタン等の定型呼出だけ。帳票や入力値のイベント本文は採取しない。
    const markup = html.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
    const calls = markup.matchAll(/\s(?:onclick|oninput|onchange)="((?:A|O|EnT|ParticipationUI)\.\w+\((?:this\.value)?\))"/g);
    attrs = [...new Set([...attrs, ...Array.from(calls, m => m[1])])];
  }
  const elements = ["'self'", ...scripts].join(" ");
  const events = attrs.length ? ["'unsafe-hashes'", ...attrs.map(hash)].join(" ") : "'none'";
  // CSP3では要素と属性をそれぞれ制限。属性指定を解釈しない旧ブラウザだけは従来の操作を保つ。
  const fallback = attrs.length ? "'self' 'unsafe-inline'" : elements;
  return contentSecurityPolicy(`script-src ${fallback}; script-src-elem ${elements}; script-src-attr ${events}`);
}

module.exports = { contentSecurityPolicy, isProtectedShell: file => handlers.has(file), shellCsp };
