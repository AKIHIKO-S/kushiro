const { createHash } = require("node:crypto");

const WINDOW_MS = 60_000;
const MAX_KEYS = 4096;
const hash = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// 満杯では有効な制限を追い出さず、新規キーだけを最短の空き時刻まで待たせる。
function boundedMap(max, now) {
  const hits = new Map();
  let cleanupAt = 0;
  let capacityRetryAt = null;
  function cleanup(time) {
    for (const [storedKey, times] of hits) {
      if (times.at(-1) <= time - WINDOW_MS) hits.delete(storedKey);
    }
    cleanupAt = time + 1000;
    capacityRetryAt = null;
  }
  return key => {
    const time = now();
    if (time >= cleanupAt) cleanup(time);
    const times = (hits.get(key) || []).filter(t => t > time - WINDOW_MS);
    if (times.length >= max) return times[0] + WINDOW_MS;
    if (!hits.has(key) && hits.size >= MAX_KEYS) {
      if (capacityRetryAt === null) {
        capacityRetryAt = Infinity;
        for (const stored of hits.values()) capacityRetryAt = Math.min(capacityRetryAt, stored.at(-1) + WINDOW_MS);
      }
      if (capacityRetryAt > time) return capacityRetryAt;
      cleanup(time);
    }
    times.push(time);
    hits.set(key, times);
    capacityRetryAt = null;
    return 0;
  };
}

function createEntryRateLimit({ clientIp, now = Date.now, deadlineAt = () => null }) {
  const ipLimits = { submit: 120, receipt: 240, review: 240, template: 60, upload: 20 };
  const opLimits = { submit: 10, receipt: 30, review: 30 };
  const ipHits = Object.fromEntries(Object.entries(ipLimits).map(([kind, max]) => [kind, boundedMap(max, now)]));
  const opHits = Object.fromEntries(Object.entries(opLimits).map(([kind, max]) => [kind, boundedMap(max, now)]));
  const guarded = new WeakMap();
  const kindOf = req => req.query?.review === "receipt" ? "receipt" : req.query?.review === "duplicates" ? "review" : "submit";

  function reject(req, res, kind, retryAt) {
    const time = now();
    const seconds = Math.max(1, Math.ceil((retryAt - time) / 1000));
    const deadline = kind === "submit" || kind === "review" ? deadlineAt(req.params?.id) : null;
    res.setHeader("Retry-After", String(seconds));
    res.setHeader("Cache-Control", "no-store");
    return res.status(429).json({ error: "操作が続いています。表示された時間まで待ってから、もう一度お試しください。",
      code: "entry_rate_limited", retry_after_seconds: seconds,
      ...(Number.isFinite(deadline) && time + seconds * 1000 >= deadline ? { retry_past_deadline: true } : {}) });
  }
  function guard(req, kind) {
    if (guarded.get(req) === kind) return 0;
    const retryAt = ipHits[kind](hash([clientIp(req)]));
    if (!retryAt) guarded.set(req, kind);
    return retryAt;
  }
  function operationKey(req) {
    const body = req.body;
    // JSON解析は呼出側の責務。不正入力でキーを量産せず、上段のIP制限で抑える。
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    if (body.receipt_key !== undefined) {
      return typeof body.receipt_key === "string" && /^[a-f0-9]{64}$/.test(body.receipt_key)
        ? hash(["receipt", req.params?.id, body.receipt_key]) : null;
    }
    const opId = req.get("X-Op-Id") || body.op_id;
    return typeof opId === "string" && opId.length > 0 && opId.length <= 200
      ? hash(["op", req.params?.id, clientIp(req), opId]) : null;
  }
  function middleware(kind) {
    return (req, res, next) => {
      const ipRetryAt = guard(req, kind);
      const key = !ipRetryAt && opHits[kind] && operationKey(req);
      const retryAt = ipRetryAt || (key ? opHits[kind](key) : 0);
      if (retryAt) return reject(req, res, kind, retryAt);
      return next();
    };
  }
  return {
    ipGuard(req, res, next) {
      const kind = kindOf(req);
      const retryAt = guard(req, kind);
      if (retryAt) return reject(req, res, kind, retryAt);
      return next();
    },
    submit: middleware("submit"), receipt: middleware("receipt"), review: middleware("review"),
    template: middleware("template"), upload: middleware("upload"),
  };
}

module.exports = { createEntryRateLimit };
