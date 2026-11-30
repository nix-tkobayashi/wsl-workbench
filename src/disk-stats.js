// Disk usage for the toolbar meters, next to CPU / MEM (#69): the Windows system drive and the WSL
// distro's root filesystem (the ext4 inside its VHDX, so "total" is the virtual disk's maximum
// size). The sampling lives in the main process (fs.statfs / `wsl.exe … df`); these pure helpers
// keep the parsing and math unit-testable.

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

module.exports = { dfArgs, RUNNING_ARGS, parseRunningDistros, parseDfOutput, statfsUsage, formatDiskGB };
