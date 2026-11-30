const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dfArgs, RUNNING_ARGS, LXSS_ARGS, parseRunningDistros, parseLxssDistros, parseDfOutput, wslImageUsage, statfsUsage, formatDiskGB } = require('../src/disk-stats');

const GB = 1024 * 1024 * 1024;

test('dfArgs asks the distro for the POSIX 1K-block row of its root filesystem', () => {
  assert.deepEqual(dfArgs('Ubuntu'), ['-d', 'Ubuntu', '--exec', 'df', '-Pk', '/']);
});

const HEADER = 'Filesystem     1024-blocks      Used Available Capacity Mounted on';
const MB = 1024; // in 1K blocks

test('parseDfOutput reads used and total from the df row', () => {
  const out = `${HEADER}\n/dev/sdc ${1000 * MB} ${200 * MB} ${600 * MB} 25% /\n`;
  assert.deepEqual(parseDfOutput(out), { used: 200 * MB * 1024, total: 1000 * MB * 1024, pct: 25 });
});

test('parseDfOutput tolerates CRLF, blank lines and a device name with spaces', () => {
  const out = `\r\n${HEADER}\r\n  my disk  100   40   60  40% /\r\n\r\n`;
  assert.deepEqual(parseDfOutput(out), { used: 40 * 1024, total: 100 * 1024, pct: 40 });
});

test('parseDfOutput takes the percentage from df itself, not from used / size', () => {
  assert.equal(parseDfOutput(`${HEADER}\n/dev/sdc 26000000 7000000 18000000 28% /\n`).pct, 28);
  assert.equal(parseDfOutput(`${HEADER}\n/dev/sdc 1000 950 0 100% /\n`).pct, 100); // root-reserved blocks
});

test('parseDfOutput rejects anything that is not a header plus a row for /', () => {
  assert.equal(parseDfOutput(''), null);
  assert.equal(parseDfOutput(undefined), null);
  assert.equal(parseDfOutput('/dev/sdc 100 40 60 40% /\n'), null); // no header: not df output
  assert.equal(parseDfOutput(`${HEADER}\n`), null);
  assert.equal(parseDfOutput('df: /: No such file or directory\nboom\n'), null);
  assert.equal(parseDfOutput(`${HEADER}\n/dev/sdc 100 40 60 40% /mnt\n`), null);
  assert.equal(parseDfOutput(`${HEADER}\n/dev/sdc 0 0 0 0% /\n`), null);
});

test('parseRunningDistros reads UTF-8 and UTF-16LE listings, non-ASCII names included', () => {
  assert.deepEqual(parseRunningDistros(Buffer.from('Ubuntu\r\nCafé\r\n', 'utf8')), ['Ubuntu', 'Café']);
  assert.deepEqual(parseRunningDistros(Buffer.from('\uFEFFUbuntu-24.04\r\nCafé\r\n', 'utf16le')), ['Ubuntu-24.04', 'Café']);
  assert.deepEqual(parseRunningDistros('Debian\n'), ['Debian']);
  assert.deepEqual(parseRunningDistros(Buffer.alloc(0)), []);
  assert.deepEqual(parseRunningDistros(null), []);
});

test('parseDfOutput treats a negative available count as a full disk', () => {
  assert.deepEqual(parseDfOutput(`${HEADER}\n/dev/sdc 1000 980 -30 100% /\n`), { used: 980 * 1024, total: 1000 * 1024, pct: 100 });
});

test('RUNNING_ARGS only lists, so it cannot start a distro', () => {
  assert.deepEqual(RUNNING_ARGS, ['--list', '--running', '--quiet']);
});

test('statfsUsage turns block counts into used / total bytes', () => {
  assert.deepEqual(statfsUsage({ bsize: 4096, blocks: 1000, bfree: 300, bavail: 250 }), { used: 750 * 4096, total: 1000 * 4096, pct: 75 });
});

test('statfsUsage accepts bigint fields', () => {
  assert.deepEqual(statfsUsage({ bsize: 4096n, blocks: 100n, bfree: 50n, bavail: 50n }), { used: 50 * 4096, total: 100 * 4096, pct: 50 });
});

test('statfsUsage rejects a missing or empty answer', () => {
  assert.equal(statfsUsage(null), null);
  assert.equal(statfsUsage({ bsize: 4096, blocks: 0, bavail: 0 }), null);
  assert.equal(statfsUsage({}), null);
});

test('formatDiskGB shows whole GB, with a decimal only below 10 GB', () => {
  assert.equal(formatDiskGB(476.4 * GB), '476');
  assert.equal(formatDiskGB(9.25 * GB), '9.3');
  assert.equal(formatDiskGB(0), '0.0');
  assert.equal(formatDiskGB(undefined), '0.0');
});

test('parseLxssDistros maps WSL2 distro names (lower-cased) to their VHDX path', () => {
  const json = JSON.stringify([
    { DistributionName: 'Ubuntu', BasePath: 'C:\\Users\\山田\\AppData\\Local\\wsl\\{guid}', VhdFileName: 'disk.vhdx', Version: 2 },
    { DistributionName: 'Old', BasePath: '\\\\?\\C:\\Packages\\Old\\LocalState\\', VhdFileName: null, Version: 2 },
    { DistributionName: 'Legacy', BasePath: 'C:\\wsl1', VhdFileName: null, Version: 1 },
    { DistributionName: null, BasePath: null, VhdFileName: null, Version: null },
  ]);
  assert.deepEqual([...parseLxssDistros('\uFEFF' + json + '\r\n')], [
    ['ubuntu', 'C:\\Users\\山田\\AppData\\Local\\wsl\\{guid}\\disk.vhdx'],
    ['old', '\\\\?\\C:\\Packages\\Old\\LocalState\\ext4.vhdx'],
  ]);
});

test('parseLxssDistros accepts a single object and rejects junk', () => {
  assert.deepEqual([...parseLxssDistros('{"DistributionName":"Debian","BasePath":"D:\\\\wsl","Version":2}')], [['debian', 'D:\\wsl\\ext4.vhdx']]);
  assert.equal(parseLxssDistros('').size, 0);
  assert.equal(parseLxssDistros(null).size, 0);
  assert.equal(parseLxssDistros('not json').size, 0);
  assert.equal(parseLxssDistros('[]').size, 0);
  assert.equal(parseLxssDistros('null').size, 0);
});

test('LXSS_ARGS only reads the registry, as UTF-8', () => {
  assert.match(LXSS_ARGS[LXSS_ARGS.length - 1], /OutputEncoding=\[Text\.Encoding\]::UTF8/);
  assert.match(LXSS_ARGS[LXSS_ARGS.length - 1], /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss/);
});

test('wslImageUsage measures used against the image size and keeps the ceiling', () => {
  const df = { used: 77 * GB, total: 1007 * GB, pct: 9 };
  assert.deepEqual(wslImageUsage(df, 98 * GB), { used: 77 * GB, total: 98 * GB, pct: 79, fullPct: 9, max: 1007 * GB });
});

test('wslImageUsage reports used and image as measured, clamping only the percentage', () => {
  assert.deepEqual(wslImageUsage({ used: 50 * GB, total: 1000 * GB, pct: 6 }, 40 * GB), { used: 50 * GB, total: 40 * GB, pct: 100, fullPct: 6, max: 1000 * GB });
  assert.deepEqual(wslImageUsage({ used: 950 * GB, total: 1000 * GB, pct: 100 }, 1010 * GB), { used: 950 * GB, total: 1010 * GB, pct: 94, fullPct: 100, max: 1000 * GB });
  assert.equal(wslImageUsage({ used: 950 * GB, total: 1000 * GB, pct: 100 }, 990 * GB).pct, 96); // not df's 100
});

test('wslImageUsage falls back to df alone without an image size', () => {
  const df = { used: 10 * GB, total: 100 * GB, pct: 11 };
  for (const size of [null, undefined, 0, NaN]) assert.deepEqual(wslImageUsage(df, size), { ...df, fullPct: 11 });
  assert.equal(wslImageUsage(null, 98 * GB), null);
});
