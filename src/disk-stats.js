// Disk usage for the toolbar meters, next to CPU / MEM (#69): the Windows system drive and the WSL
// distro's root filesystem. For WSL the meter's maximum is the current size of the distro's VHDX
// file on the Windows side, not the ext4 size df reports: the VHDX grows on demand up to that
// (usually 1 TB) ceiling, so used / image shows how much room is left before the image has to
// grow again. The sampling lives in the main process (fs.statfs / fs.stat / `wsl.exe … df`);
// these pure helpers keep the parsing and math unit-testable.

// POSIX output format in 1K blocks: the one form GNU and BusyBox df (Alpine) both print the same way.
function dfArgs(distro) {
  return ['-d', distro, '--exec', 'df', '-Pk', '/'];
}

// Lists the distros that are running right now, without starting one. Sampling only those keeps
// the meter from booting a distro (or the whole VM) the user stopped with `wsl --terminate` /
// `wsl --shutdown`.
const RUNNING_ARGS = ['--list', '--running', '--quiet'];

// `wsl.exe --list --running --quiet` stdout (a Buffer) → distro names. wsl.exe prints UTF-16LE
// unless WSL_UTF8=1 is set, so the encoding is detected from the bytes (UTF-16LE text of this kind
// always carries NUL bytes; UTF-8 never does) rather than trusting the environment.
function parseRunningDistros(stdout) {
  if (!stdout) return [];
  const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), 'utf8');
  const text = buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8');
  return text.replace(/\uFEFF/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function usage(usedBytes, totalBytes) {
  if (!(totalBytes > 0) || !(usedBytes >= 0)) return null;
  const used = Math.min(usedBytes, totalBytes);
  return { used, total: totalBytes, pct: Math.max(0, Math.min(100, Math.round((used / totalBytes) * 100))) };
}

// `df -Pk /` stdout → { used, total, pct }, or null when its last line is not a POSIX df row for
// `/` (device, 1K blocks, used, available, capacity, mount point). Total is the filesystem size
// (what `df -h` shows). The percentage is df's own capacity column, not used / size: ext4 reserves
// blocks for root, so used / size would never reach 100% on a disk that is in fact full.
function parseDfOutput(stdout) {
  const rows = String(stdout || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const m = rows.length >= 2 ? /\s(\d+)\s+(\d+)\s+-?\d+\s+(\d+)%\s+\/$/.exec(rows[rows.length - 1]) : null;
  if (!m) return null;
  const size = Number(m[1]) * 1024;
  const used = Number(m[2]) * 1024;
  if (!(size > 0)) return null;
  return { used: Math.min(used, size), total: size, pct: Math.min(100, Number(m[3])) };
}

// Where each WSL2 distro keeps its VHDX: the Lxss registry key, read through PowerShell as UTF-8
// JSON (reg.exe prints in the OEM code page, which mangles a non-ASCII profile path).
const LXSS_ARGS = ['-NoProfile', '-NonInteractive', '-Command',
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json -Compress @(Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' -ErrorAction SilentlyContinue | Get-ItemProperty | Select-Object DistributionName,BasePath,VhdFileName,Version)"];

// That JSON → Map of lower-cased distro name → VHDX path. WSL1 distros have no VHDX and are left
// out; VhdFileName is absent on older WSL builds, where the file is always ext4.vhdx.
function parseLxssDistros(stdout) {
  const map = new Map();
  let rows;
  try {
    rows = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim());
  } catch {
    return map;
  }
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    if (!row || typeof row.DistributionName !== 'string' || typeof row.BasePath !== 'string') continue;
    if (!row.DistributionName || !row.BasePath || Number(row.Version) !== 2) continue;
    const file = typeof row.VhdFileName === 'string' && row.VhdFileName ? row.VhdFileName : 'ext4.vhdx';
    map.set(row.DistributionName.toLowerCase(), `${row.BasePath.replace(/[\\/]+$/, '')}\\${file}`);
  }
  return map;
}

// df's answer measured against the VHDX's current file size. `total` becomes the image size and
// `max` the filesystem size; `pct` is used / image (the bar), `fullPct` df's own
// capacity (how full the disk really is — what the warning colors follow, since an image that
// only ever grew sits near 100% of itself all the time). Without a usable image size df's answer
// is returned as is, with no `max`.
function wslImageUsage(df, imageBytes) {
  if (!df) return null;
  const image = Number(imageBytes);
  if (!(image > 0)) return { ...df, fullPct: df.pct };
  // Both numbers are shown as measured: df can briefly count more than the file holds (writes not
  // yet flushed to the image), which reads as a full bar. `max` is the size of the filesystem
  // inside the image — what the distro can ever hold, however far the file grows.
  const pct = Math.max(0, Math.min(100, Math.round((df.used / image) * 100)));
  return { used: df.used, total: image, pct, fullPct: df.pct, max: df.total };
}

// fs.statfs() result → { used, total, pct } (null for an unusable answer). Free space is bavail —
// what the user can actually write — so quota'd volumes report what matters.
function statfsUsage(stats) {
  if (!stats) return null;
  const bsize = Number(stats.bsize);
  const total = Number(stats.blocks) * bsize;
  const free = Number(stats.bavail) * bsize;
  if (!(total > 0) || !(free >= 0)) return null;
  return usage(total - free, total);
}

// Whole GB at meter size ("123"), one decimal below 10 GB so a small disk doesn't read as 0.
function formatDiskGB(bytes) {
  const gb = Math.max(0, bytes || 0) / (1024 * 1024 * 1024);
  return gb < 10 ? gb.toFixed(1) : String(Math.round(gb));
}

module.exports = { dfArgs, RUNNING_ARGS, LXSS_ARGS, parseRunningDistros, parseLxssDistros, parseDfOutput, wslImageUsage, statfsUsage, formatDiskGB };
