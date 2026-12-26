// 運用モードごとに使える画面・API・起動ファイルを定める。申込集計と大会運営、観戦試演の境界になる。
// 運営アプリの表示モード。
//   full  = 従来どおり全機能
//   entry = 申込集計に特化。組合せ・試合・観戦・表彰・統計などの入口だけを閉じる(コードもデータも消さない)
// モードの決め方: 環境変数 KTTA_APP_MODE があればそれを固定値にする > オーナーが管理画面で選んだ値(app_kv) > 既定 entry。
// API は「残すものだけを列挙」する。新しい API を足したとき、入れ忘れても申込集計モードで表に出ないようにするため。
const MODES = ["full", "entry"];
const DEFAULT_MODE = "entry";
const KV_KEY = "app_mode";

function resolveMode(envValue, storedValue) {
  // プレゼン専用の別環境でだけ有効化する。本番のモード切替には追加しない。
  if (envValue === "spectator") return "spectator";
  if (MODES.includes(envValue)) return envValue;
  if (MODES.includes(storedValue)) return storedValue;
  return DEFAULT_MODE;
}

const T = "/api/tournaments/[^/]+";
const E = "/api/entrants/[^/]+";
const ENTRY_MODE_API = [
  [new RegExp(`^${T}/kushiro/standings[.]xlsx$`), ["GET"]],
  [new RegExp(`^${T}/kushiro$`), ["GET", "POST"]],
  [/^\/api\/admin\/team-ledger$/, ["GET", "HEAD"]],
  [/^\/api\/admin\/entry-statistics(\/[^/]+\/(settings|export\.xlsx|group\/[^/]+\/export\.xlsx|corrections(\.xlsx|\/read)?))?$/],
  // 認証(監督・選手・審判の入口は閉じる)と本体の保守
  [/^\/api\/auth\/session$/],
  [/^\/api\/auth\/(admin|owner|applicant)\/session$/],
  [/^\/api\/auth\/applicant\/recover$/, ["POST"]],
  [/^\/api\/auth\/admin\/register$/, ["POST"]],
  [/^\/api\/admin\/notifications$/, ["GET", "HEAD"]],
  [/^\/api\/admin\/record-history\/[^/]+\/[^/]+$/, ["GET", "HEAD"]],
  [/^\/api\/auth\/admin\/(password|password-reset|activate)$/, ["POST"]],
  // 2段階認証とパスキー(ログインの2段階目と、本人の「ログインの設定」)
  [/^\/api\/auth\/admin\/(code|code\/resend|backup-code|passkey\/options|passkey\/verify|passkeys|passkeys\/options|passkey-reminder\/defer|backup-codes)$/, ["POST"]],
  [/^\/api\/auth\/admin\/security$/, ["GET", "HEAD"]],
  [/^\/api\/auth\/demo-launch$/, ["POST"]],
  [/^\/api\/auth\/admin\/(passkeys\/[^/]+|trusted-devices)$/, ["DELETE"]],
  [/^\/api\/app-mode$/],
  [/^\/api\/public\/match-paper\/test$/, ["POST"]],
  [/^\/api\/public\/match-paper\/(mac|windows)\.zip$/, ["GET","HEAD"]],
  [/^\/api\/health$/],
  [/^\/api\/diagnostics(\/clear)?$/],
  [/^\/api\/mail\/(status|test)$/],
  [/^\/api\/owner\//],
  [/^\/api\/admin\/snapshots(\/(download|restore))?$/],
  [/^\/api\/admin\/purge-submission-pii$/],
  [/^\/api\/admin\/qr$/],
  [/^\/api\/admin\/historical-ledgers$/, ["GET", "HEAD"]],
  [/^\/api\/admin\/historical-ledgers\/[^/]+(\/(roster|decisions|identity|identity-candidates|matches(\/[^/]+\/(void|review))?))?$/],
  [/^\/api\/export\/all$/],
  [/^\/api\/admin\/export-log$/, ["POST"]],
  [/^\/api\/import\/players$/],
  // 選手DBの一般公開(/players)。読み取りだけ。出す項目は lib/public-players.js が限定する
  [/^\/api\/pub\/(players|schools|tournaments)(\/[^/]+)?$/, ["GET", "HEAD"]],
  // 公開の申込
  [/^\/api\/public\/open-tournaments$/],
  [/^\/api\/public\/tournaments\/[^/]+\/(submit-team-entry|entry-template\.xlsx|entry-template\/read|suggest-ticket|suggest\/teams|suggest\/players|check-duplicate)$/],
  [/^\/api\/forms\/submit$/],
  [/^\/api\/events-catalog$/],
  [/^\/api\/used-events$/],
  // 申込者本人の確認・修正、本部の申込管理
  [/^\/api\/applicant\//],
  [/^\/api\/submissions\//],
  // 大会の作成と申込の集計
  [/^\/api\/tournaments$/],
  [new RegExp(`^${T}$`)],
  [new RegExp(`^${T}/(submissions|entry-changes|applicants|applicants\\.xlsx|aggregation\\.xlsx)$`)],
  [new RegExp(`^${T}/sheet-backup(/resend)?$`)],   // Googleスプレッドシートへの控えの状況と再送
  [new RegExp(`^${T}/entry-backup\\.(json|xlsx)$`), ["GET", "HEAD"]],   // この大会の申込のバックアップ(オーナーのみ)
  [new RegExp(`^${T}/entry-restore(/preview)?$`), ["POST"]],            // 保存した申込の読み込み(プレビュー→復元・オーナーのみ)
  [new RegExp(`^${T}/desk/manual$`), ["GET", "HEAD", "POST"]],
  [new RegExp(`^${T}/desk/manual-template(\\.xlsx|/read)$`), ["GET", "HEAD", "POST"]],
  [new RegExp(`^${T}/desk$`), ["GET", "HEAD"]],
  [new RegExp(`^${T}/desk/(name-review|pair-review)$`), ["POST"]],
  [/^\/api\/entry-desk\/(tournaments|reviews)$/, ["GET", "HEAD"]],
  [new RegExp(`^${T}/reception\\.html$`), ["GET", "HEAD"]],
  [new RegExp(`^${T}/reception\\.xlsx$`), ["GET", "HEAD"]],
  [new RegExp(`^${T}/receipt-print\\.html$`), ["GET", "HEAD"]],
  // 台の割り当て(進行管理のうち、コート配置の表示と「台へ呼ぶ・台から戻す」だけ)。結果入力・審判・組合せ・観戦は閉じたまま
  [new RegExp(`^${T}/operations$`), ["GET", "HEAD"]],
  [new RegExp(`^${T}/court-layout$`), ["PUT"]],
  [/^\/api\/matches\/[^/]+\/(call|uncall)$/, ["POST"]],
  [/^\/api\/public\/tournaments\/[^/]+\/ops-version$/, ["GET", "HEAD"]],   // 画面の自動更新(変化の有無だけ返す)
  [new RegExp(`^${T}/entry-settings(/.*)?$`)],
  [new RegExp(`^${T}/entry-form-config$`)],
  [new RegExp(`^${T}/entries$`)],
  [new RegExp(`^${T}/entries/[^/]+/(status|fix)$`)],
  [new RegExp(`^${T}/entry-issues(/bulk-fix)?$`)],
  [/^\/api\/submissions\/[^/]+\/delete$/, ["POST"]],
  [new RegExp(`^${T}/deleted-submissions$`), ["GET", "HEAD"]],
  [/^\/api\/deleted-submissions\/[^/]+\/restore$/, ["POST"]],
  [new RegExp(`^${T}/player-matches(/rematch)?$`)],
  [new RegExp(`^${T}/player-sync/(plan|apply)$`)],
  [/^\/api\/player-merge\/(candidates|not-same|not-same\/remove)$/],
  [new RegExp(`^${T}/entrants$`), ["GET", "HEAD"]],   // 一括削除は組合せのやり直し用なので閉じる
  [new RegExp(`^${T}/entrants/(stats|validate)$`)],
  // 申込一覧からの出場者編集
  [new RegExp(`^${E}$`)],
  [new RegExp(`^${E}/(link|suggest-player|create-player|resolve-branch|member-from-player|player-match)$`)],
  // 選手データベース(名寄せ用)
  [/^\/api\/players$/],
  [/^\/api\/participation\/(preview|apply|remove|seasons|stats|list|link)$/],
  [/^\/api\/players\/(cleanup-invalid|normalize-categories|normalize-branches|infer-branches|infer-furigana|apply-fill|entry-furigana\/preview|entry-furigana\/apply|rename-team|rename-teams|rename-teams\/read|teams-without-branch|branches-by-team)$/],
  [/^\/api\/players\/rename-team\/candidates$/, ["GET", "HEAD"]],
  [/^\/api\/players\/(?!jtta-summary$)[^/]+$/],
  // JTTA Park登録の紐づけ(選手台帳)。申込集計モードでも台帳を開けるよう、管理者/オーナー限定の4本だけ通す
  [/^\/api\/players\/jtta-summary$/, ["GET", "HEAD"]],
  [/^\/api\/players\/[^/]+\/jtta$/, ["GET", "HEAD", "PUT"]],
  [/^\/api\/players\/jtta\/import$/, ["POST"]],
  [/^\/api\/players\/[^/]+\/match-records$/, ["GET", "HEAD"]],
  [/^\/api\/players\/[^/]+\/match-report$/, ["GET", "HEAD"]],
  [/^\/api\/players\/[^/]+\/issue-number$/, ["POST"]],
  [/^\/api\/players\/[^/]+\/(merge|affiliations)$/],
  [/^\/api\/affiliations\/(backfill|[^/]+(\/end)?)$/],
  [/^\/api\/player-merge\/candidates$/],
  [/^\/api\/player-merges(\/[^/]+\/undo)?$/],
  [/^\/api\/registered-teams(\/[^/]+)?$/],
];

function isApiAllowedInEntryMode(method, apiPath) {
  const m = String(method || "GET").toUpperCase();
  const p = String(apiPath || "").toLowerCase().replace(/\/+$/, "");
  return ENTRY_MODE_API.some(([re, methods]) => re.test(p) && (!methods || methods.includes(m)));
}

const SPECTATOR_MODE_API = [
  [/^\/api\/push\/vapid-public-key$/, ["GET"]],
  [/^\/api\/public\/tournaments\/[^/]+\/watch(?:\/(?:test|status|call))?$/, ["POST"]],
  [new RegExp(`^${T}/papers$`), ["GET", "HEAD"]],
  [new RegExp(`^${T}/papers/(approve|issue|printer|reporting|format|checked|pdf)$`), ["POST"]],
  [/^\/api\/match-paper\/scan$/, ["POST"]],
  [/^\/api\/public\/match-paper\/(open|report|test)$/, ["POST"]],
  [/^\/api\/public\/match-paper\/(mac|windows)\.zip$/, ["GET","HEAD"]],
  [/^\/api\/matches\/[^/]+\/(approve-result|reject-result)$/, ["POST"]],
  [/^\/api\/qr\.svg$/, ["GET", "HEAD"]],
  [/^\/api\/(app-mode|health)$/, ["GET", "HEAD"]],
  [/^\/api\/auth\/session$/, ["GET", "HEAD", "DELETE"]],
  [/^\/api\/auth\/admin\/session$/, ["POST"]],
  [/^\/api\/auth\/demo-session$/, ["POST"]],
  [/^\/api\/tournaments$/, ["GET", "HEAD"]],
  [new RegExp(`^${T}$`), ["GET", "HEAD", "PUT"]],
  [new RegExp(`^${T}/(operations|team-rosters|best8|bracket/export|op-log)$`), ["GET", "HEAD"]],
  [new RegExp(`^${T}/(court-layout|op-settings)$`), ["PUT"]],
  [new RegExp(`^${T}/undo$`), ["POST"]],
  [/^\/api\/admin\/tournaments\/[^/]+\/compare$/, ["PUT"]],
  [/^\/api\/players$/, ["GET", "HEAD"]],
  [/^\/api\/matches\/[^/]+$/, ["GET", "HEAD"]],
  [/^\/api\/matches\/[^/]+\/(call|uncall|recall|referee|finish|correct|confirm-result)$/, ["POST"]],
  [/^\/api\/matches\/[^/]+\/(referee-required|call-count)$/, ["PUT"]],
  [/^\/api\/public\/tournaments(\/[^/]+)?$/, ["GET", "HEAD"]],
  [/^\/api\/public\/tournaments\/[^/]+\/(live|ops-version|ops-stream|match-list|matches|standings|bracket\/export)$/, ["GET", "HEAD"]],
];
function isApiAllowedInSpectatorMode(method, apiPath) {
  const m = String(method || "GET").toUpperCase();
  const p = String(apiPath || "").toLowerCase().replace(/\/+$/, "");
  return SPECTATOR_MODE_API.some(([re, methods]) => re.test(p) && methods.includes(m));
}

// 申込集計モードで閉じる公開画面。画面の部品(sw.js・manifest・画像)は古い端末の Service Worker 更新に要るので通す。
function isHiddenPageInEntryMode(pagePath) {
  const p = String(pagePath || "").toLowerCase();
  if (p === "/") return true;
  if (!/^\/(viewer|ref)(\/|$)/.test(p)) return false;
  return !/\.(js|webmanifest|json|svg|png|ico|css)$/i.test(p);
}

// 大会運営モード(full)で閉じる入口。組合せの「配置する・自動で作る・画面で編集する」仕組みは外し、
// 組合せは JSON の取り込み(POST /bracket/import)で入れる方針(2026-11-20 オーナー決定)。コードは消さず入口だけ閉じる(戻せる)。
// 申込のフォーム作成・公開、申込の確認、名簿の作成は申込集計モードの機能なので、画面からも外している。
const FULL_MODE_CLOSED = [
  new RegExp(`^${T}/bracket/(generate|draw|advance-byes|draw-readiness|undo-draw|draw-log|draw-diff|proximity|swap-partner|swap-doubles-order|import-xlsx|roster-template\\.xlsx|resync-names|relink|set-seed-round|add-seed|promote-seed|print-log)$`),
  new RegExp(`^${T}/bracket/sheet(/.*)?$`),
  new RegExp(`^${T}/(kumiawase|league)/.*$`),
  new RegExp(`^${T}/seed-suggestions(/apply)?$`),
  new RegExp(`^${T}/entrants/upload-excel$`),
  new RegExp(`^${T}/entries/[^/]+/seed$`),
  /^\/api\/templates\/bracket-import\.xlsx$/,
];
function isApiClosedInFullMode(method, path) {
  const p = String(path || "").replace(/\/+$/, "");
  return FULL_MODE_CLOSED.some(re => re.test(p));
}

module.exports = { MODES, DEFAULT_MODE, KV_KEY, resolveMode, isApiAllowedInEntryMode, isHiddenPageInEntryMode, isApiClosedInFullMode, isApiAllowedInSpectatorMode };
