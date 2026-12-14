const { test } = require('node:test');
const assert = require('node:assert/strict');
const totp = require('../src/totp');

const b32 = (ascii) => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const b of Buffer.from(ascii)) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += A[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
};
const SHA1_KEY = b32('12345678901234567890');
const SHA256_KEY = b32('12345678901234567890123456789012');
const SHA512_KEY = b32('1234567890123456789012345678901234567890123456789012345678901234');

test('RFC 6238 test vectors (8 digits, SHA1 / SHA256 / SHA512)', () => {
  const cases = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901']
  ];
  for (const [t, s1, s256, s512] of cases) {
    const at = t * 1000;
    assert.equal(totp.totpCode(`otpauth://totp/x?secret=${SHA1_KEY}&digits=8`, at).code, s1);
    assert.equal(totp.totpCode(`otpauth://totp/x?secret=${SHA256_KEY}&digits=8&algorithm=SHA256`, at).code, s256);
    assert.equal(totp.totpCode(`otpauth://totp/x?secret=${SHA512_KEY}&digits=8&algorithm=SHA512`, at).code, s512);
  }
});

test('defaults: 6 digits, 30 s period; remaining counts down to the next step', () => {
  const uri = `otpauth://totp/Example:alice%40example.com?secret=${SHA1_KEY}&issuer=Example`;
  const r = totp.totpCode(uri, 59 * 1000);
  assert.deepEqual(r, { code: '287082', remaining: 1, expiresAt: 60000, period: 30 });
  assert.equal(totp.totpCode(uri, 59999).expiresAt, 60000);
  assert.equal(totp.totpCode(uri, 60 * 1000).remaining, 30);
  assert.equal(totp.parseOtpauth(uri).label, 'Example:alice@example.com');
});

test('secret: lower case, spaces and padding are accepted', () => {
  const messy = SHA1_KEY.toLowerCase().replace(/(.{4})/g, '$1 ').trim();
  assert.equal(totp.totpCode(`otpauth://totp/x?secret=${encodeURIComponent(messy)}==`, 59000).code, '287082');
  assert.equal(totp.totpCode(`  otpauth://totp/x?secret=${SHA1_KEY}\n`, 59000).code, '287082');
});

test('not a usable TOTP URI → null', () => {
  for (const bad of [
    null, 42, '', 'hello', SHA1_KEY,
    `otpauth://hotp/x?secret=${SHA1_KEY}&counter=1`,
    'otpauth://totp/x',
    'otpauth://totp/x?secret=not*base32',
    `otpauth://totp/x?secret=${SHA1_KEY}&algorithm=MD5`,
    `otpauth://totp/x?secret=${SHA1_KEY}&digits=4`,
    `otpauth://totp/x?secret=${SHA1_KEY}&period=0`
  ]) {
    assert.equal(totp.totpCode(bad), null, String(bad));
    assert.equal(totp.isOtpauth(bad), false, String(bad));
  }
});

test('a long run of "=" in the secret is rejected quickly (no regex backtracking)', () => {
  const started = Date.now();
  assert.equal(totp.totpCode(`otpauth://totp/x?secret=${'='.repeat(200000)}x`), null);
  assert.ok(Date.now() - started < 1000);
});

test('base32: truncated or non-canonical secrets are refused', () => {
  assert.equal(totp.base32Decode('MZXW6YQ').toString(), 'foob');
  assert.equal(totp.base32Decode('MZXW6===').toString(), 'foo');
  assert.equal(totp.base32Decode('MZXW6A'), null); // 6 chars: not whole bytes
  assert.equal(totp.base32Decode('MZXW7'), null); // non-zero padding bits
});
