const crypto = require("node:crypto");

// ── 合成の認証器(端末の代わり) ──
const sha256 = data => crypto.createHash("sha256").update(data).digest();
function cbor(value) {
  const head = (major, n) => n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n])
    : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}
function authenticator(ORIGIN, RP_ID = new URL(ORIGIN).hostname) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = crypto.randomBytes(32);
  let counter = 0;
  let userHandle = "";
  const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const counterBytes = () => { const b = Buffer.alloc(4); b.writeUInt32BE(++counter); return b; };
  return {
    create(options, { origin = ORIGIN, flags = 0x45 } = {}) {
      userHandle = options.user.id;
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
      const length = Buffer.alloc(2); length.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([sha256(RP_ID), Buffer.from([flags]), counterBytes(), Buffer.alloc(16), length, credentialId, cose]);
      const id = credentialId.toString("base64url");
      return { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: {
        clientDataJSON: clientData("webauthn.create", options.challenge, origin).toString("base64url"),
        attestationObject: cbor({ fmt: "none", attStmt: {}, authData }).toString("base64url"), transports: ["internal"] } };
    },
    get(options, { origin = ORIGIN, flags = 0x05, rpId = RP_ID } = {}) {
      const authData = Buffer.concat([sha256(rpId), Buffer.from([flags]), counterBytes()]);
      const data = clientData("webauthn.get", options.challenge, origin);
      const signature = crypto.sign("sha256", Buffer.concat([authData, sha256(data)]), privateKey);
      const id = credentialId.toString("base64url");
      return { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: {
        clientDataJSON: data.toString("base64url"), authenticatorData: authData.toString("base64url"),
        signature: signature.toString("base64url"), userHandle } };
    },
  };
}

module.exports = { authenticator };
