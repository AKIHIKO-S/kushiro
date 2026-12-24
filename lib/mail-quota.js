// メールの送信上限と宛先別の送信結果を扱う。確実に未送信と判定した宛先だけを再試行できるようにする。
const addressparser = require("nodemailer/lib/addressparser");
const { domainToASCII } = require("node:url");
const DAY_MS = 86_400_000;
const STORE_RETRY_MS = 60_000;

class MailQuotaWait extends Error {
  constructor(retryAt) {
    super("通知メールの送信枠が空くまで待機します");
    this.code = "mail_quota_wait";
    this.deferred = true;
    this.retry_at = Number.isFinite(retryAt) && retryAt > Date.now() ? retryAt : Date.now() + STORE_RETRY_MS;
  }
}

function mailFailure(err) {
  if (err instanceof MailQuotaWait) return { ok: false, deferred: true, retry_at: err.retry_at, code: err.code };
  if (err.entryDeliveryState === "sent") return { ok: true, recordedAt: err.recordedAt };
  if (err.entryDeliveryState === "held") return { ok: false, recoveryHold: true };
  // SMTP応答本文には宛先や認証情報が含まれ得るため、呼び出し元へはコードだけ返す。
  return { ok: false, code: err.code || "mail_send_failed" };
}

function addresses(value) {
  if (Array.isArray(value)) return value.flatMap(addresses);
  if (!value) return [];
  if (typeof value === "object") return addresses(value.group || value.address);
  return addressparser(value, { flatten: true }).map(a => a.address).filter(Boolean);
}

function addressKey(address) {
  const at = address.lastIndexOf("@");
  // SMTPUTF8/ASCII表記の差で受付済み予約を返さないよう、照合時だけドメインをそろえる。
  const domain = address.slice(at + 1);
  return (address.slice(0, at + 1) + (domainToASCII(domain) || domain)).toLowerCase();
}

function recipientOutcome(to, info) {
  const intended = addresses(to);
  if (intended.length !== 1) return "unknown";
  const key = addressKey(intended[0]);
  const accepted = addresses(info.accepted).some(address => addressKey(address) === key);
  const rejected = addresses(info.rejected);
  if (accepted && !rejected.length) return "sent";
  if (!accepted && rejected.some(address => addressKey(address) === key)) return "unsent";
  return "unknown";
}

function definitelyUnsent(err) {
  if (err.noSmtpAttempt === true) return true;
  if (err.code === "EAUTH" || err.code === "EDNS") return true;
  if (err.code === "EENVELOPE" && err.command === "API") return true;
  // DATAの明示拒否とMAIL FROMの拒否は、RCPT受付と異なり本文の最終受付ではない。
  return err.responseCode >= 400 && err.responseCode < 600 && ["MAIL FROM", "DATA"].includes(err.command);
}

function memoryStore() {
  const reservations = new Map();
  let sequence = 0;
  return {
    reserve(limit, now) {
      for (const [id, at] of reservations) if (at <= now - DAY_MS) reservations.delete(id);
      if (reservations.size >= limit) return { ok: false, retry_at: reservations.size ? Math.min(...reservations.values()) + DAY_MS : now + STORE_RETRY_MS };
      const id = ++sequence;
      reservations.set(id, now);
      return { ok: true, id };
    },
    finish(id, accepted, now) {
      if (accepted) reservations.set(id, now);
      else reservations.delete(id);
    },
  };
}

function createBulkQuota(limit) {
  let configuredStore = null;
  const fallback = memoryStore();
  return {
    // storeは同一DB上で原子的に予約する。now/retry_atはUnix時刻のミリ秒。
    configure(store) { configuredStore = store; },
    async sendMail(transporter, message) {
      const store = configuredStore || (process.env.NODE_ENV === "production" ? null : fallback);
      if (!store) throw new MailQuotaWait();
      const recipients = addresses(message.envelope ? message.envelope.to : [message.to, message.cc, message.bcc]);
      const reserved = [];
      const finish = async (accepted, rejected = [], unsent = false) => {
        const acceptedSet = new Set(addresses(accepted).map(addressKey));
        const rejectedSet = new Set(addresses(rejected).map(addressKey));
        for (const { id, address } of reserved) {
          const key = addressKey(address);
          const isAccepted = acceptedSet.has(key);
          // タイムアウト等ではSMTPの最終応答だけを失った可能性がある。予約は解放しない。
          if (!isAccepted && !rejectedSet.has(key) && !unsent) continue;
          try { await store.finish(id, isAccepted, Date.now()); }
          catch (_) { /* 確定に失敗した予約は解放せず、24時間の消費として残す。 */ }
        }
        return acceptedSet;
      };
      // 全宛先を確保してからSMTPへ渡す。枠不足による途中送信・再送の重複を防ぐ。
      try {
        for (const address of recipients) {
          const reservation = await store.reserve(limit, Date.now());
          if (reservation?.ok === false) throw new MailQuotaWait(reservation.retry_at);
          if (reservation?.ok !== true || reservation.id == null) throw new MailQuotaWait();
          reserved.push({ id: reservation.id, address });
        }
      } catch (err) {
        await finish([], [], true);
        // 回復時刻の根拠が今返した自分の予約かもしれないため、部分確保後は短期再確認する。
        if (err instanceof MailQuotaWait && reserved.length) throw new MailQuotaWait(Math.min(err.retry_at, Date.now() + STORE_RETRY_MS));
        throw err instanceof MailQuotaWait ? err : new MailQuotaWait();
      }
      let info;
      try { info = await transporter.sendMail(message); }
      catch (err) {
        // 例外のacceptedはRCPT段階の受付かもしれないため、sent確定には使わない。
        await finish([], err.rejected || [], definitelyUnsent(err));
        throw err;
      }
      // acceptedはSMTPによる受付であり、受信箱への到達を保証しない。
      const accepted = await finish(info.accepted || [], info.rejected || []);
      const ok = recipients.length > 0 && recipients.every(address => accepted.has(addressKey(address))) && !info.rejected?.length;
      return { ...info, ok };
    },
  };
}

module.exports = { createBulkQuota, mailFailure, definitelyUnsent, recipientOutcome };
