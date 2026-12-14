// One-time MFA codes (TOTP, RFC 6238) from a secret whose value is an `otpauth://totp/...` URI —
// the form authenticator apps export and QR codes carry. The secret never leaves the main process:
// the renderer only learns that a key holds one and, on request, the current code.
//
// Pure Node (no Electron) so it can be unit-tested.
const crypto = require('crypto');

const ALGORITHMS = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' };

function base32Decode(text) {
  let clean = String(text).replace(/[\s-]/g, '').toUpperCase();
  let end = clean.length;
  while (end > 0 && clean[end - 1] === '=') end--; // trailing padding (a loop: no regex backtracking)
  clean = clean.slice(0, end);
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) return null;
  // RFC 4648: a final group of 1, 3 or 6 characters can't come from whole bytes (a truncated or
  // mistyped secret), so it is refused instead of silently giving codes from a different key.
  if ([1, 3, 6].includes(clean.length % 8)) return null;
  let bits = 0;
  let acc = 0;
  const out = [];
  for (const ch of clean) {
    acc = (acc << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  if (acc & ((1 << bits) - 1)) return null; // leftover bits must be zero padding
  return out.length ? Buffer.from(out) : null;
}

// → { key: Buffer, algorithm, digits, period, label } or null when the value isn't a usable
// otpauth://totp URI (HOTP counters are not supported: the app would have to store the counter).
function parseOtpauth(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^otpauth:\/\/totp\//i.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  const p = url.searchParams;
  const key = base32Decode(p.get('secret') || '');
  if (!key) return null;
  const algorithm = ALGORITHMS[String(p.get('algorithm') || 'SHA1').toUpperCase()];
  const digits = p.has('digits') ? Number(p.get('digits')) : 6;
  const period = p.has('period') ? Number(p.get('period')) : 30;
  if (!algorithm || !Number.isInteger(digits) || digits < 6 || digits > 10) return null;
  if (!Number.isInteger(period) || period < 1 || period > 3600) return null;
  let label = '';
  try { label = decodeURIComponent(url.pathname.replace(/^\/+/, '')); } catch { label = ''; }
  return { key, algorithm, digits, period, label };
}

function isOtpauth(value) { return parseOtpauth(value) !== null; }

function hotp(key, counter, algorithm, digits) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = mac.readUInt32BE(off) & 0x7fffffff;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

// → { code, remaining (whole s until it changes), expiresAt (epoch ms when it changes), period }
// or null when the value isn't a TOTP URI.
function totpCode(value, now = Date.now()) {
  const o = parseOtpauth(value);
  if (!o) return null;
  const secs = Math.floor(now / 1000);
  const step = Math.floor(secs / o.period);
  return {
    code: hotp(o.key, step, o.algorithm, o.digits),
    remaining: o.period - (secs % o.period),
    expiresAt: (step + 1) * o.period * 1000,
    period: o.period
  };
}

module.exports = { base32Decode, parseOtpauth, isOtpauth, totpCode };
