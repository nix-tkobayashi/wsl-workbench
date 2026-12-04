// Task panels → files an agent in the terminal can read (e.g. "look at my GitHub tasks"): each
// time a panel's list is fetched, the same list is written as JSON into the workspace's distro:
//   ~/.cache/wsl-workbench/tasks/<workspace slug>/<panel>.json
// (always ~/.cache: wsl.exe's shell doesn't read the startup files a terminal's XDG_CACHE_HOME
// may come from, so a fixed place is the one both sides agree on).
// Only what the panel shows (titles, URLs, roles, dates) — never a token. Local distros only.
//
// Pure (no Electron, no filesystem access): the JSON and the wsl.exe arguments are built here and
// run by main, so both can be unit-tested.

const FORMAT = 'wsl-workbench-tasks';
const VERSION = 1;
const ITEMS_MAX = 2000; // far above what a panel lists; bounds the file whatever a provider returns

// File name of a panel id ('github', 'gitlab', 'slack', 'backlog:<space>.<domain>'), or null for an
// id that isn't one of ours. The name is a positional argument of the scripts below and a path
// segment, so it is limited to letters, digits, '.', '_' and '-', and never starts with a dot.
function exportFileName(panelId) {
  const id = String(panelId || '');
  if (!/^[a-z]+(:[A-Za-z0-9._-]+)?$/.test(id) || id.length > 120) return null;
  return `${id.replace(':', '-')}.json`;
}

// What WRITE_SCRIPT printed → the file's absolute path, as handed to a terminal by the panel
// header's →. null unless it is the path of that very file: absolute, ending in our directory,
// the workspace's slug and the panel's file name, with no control character (nor U+FFFD, which a
// chunk boundary inside a character leaves in the decoded output).
function parseWrittenPath(stdout, slug, file) {
  const part = (v) => typeof v === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(v);
  if (!part(slug) || !part(file)) return null;
  const p = String(stdout || '');
  return p.startsWith('/') && p.endsWith(`/.cache/wsl-workbench/tasks/${slug}/${file}`) && p.length <= 4096 && !/[\x00-\x1f\x7f-\x9f\ufffd]/.test(p) ? p : null;
}

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
// A value that is wrong when cut (a URL would point somewhere else): left out when too long.
const whole = (v, max) => (typeof v === 'string' && v.length <= max ? v : undefined);

// One panel item as written to the file: the fields the panels show, by name, so nothing else a
// fetcher may add later lands on disk unnoticed.
function exportItem(item) {
  const src = item && typeof item === 'object' ? item : {};
  const out = {
    ref: text(src.ref, 300),
    title: text(src.title, 2000),
    url: whole(src.url, 8000),
    kind: text(src.kind, 40),
    roles: Array.isArray(src.roles) ? src.roles.filter((r) => typeof r === 'string').slice(0, 10).map((r) => r.slice(0, 40)) : undefined,
    draft: src.draft === true ? true : undefined,
    status: text(src.status, 200),
    due: text(src.due, 40),
    updated: text(src.updated, 60)
  };
  for (const k of Object.keys(out)) if (out[k] === undefined || out[k] === '') delete out[k];
  return out;
}

// The file's content. `panel`: { id, provider, title } of task-view's panelList.
function snapshot({ ws, panel, items, truncated = false, at = new Date() }) {
  const list = (Array.isArray(items) ? items : []).slice(0, ITEMS_MAX).map(exportItem);
  return `${JSON.stringify({
    format: FORMAT,
    version: VERSION,
    workspace: { distro: ws.distro, path: ws.wslPath },
    panel: panel.id,
    provider: panel.provider,
    title: panel.title,
    fetchedAt: at.toISOString(),
    truncated: !!truncated || (Array.isArray(items) && items.length > ITEMS_MAX),
    count: list.length,
    items: list
  }, null, 2)}\n`;
}

// --- WSL side. One bash script per operation, run as
// `wsl.exe -d <distro> --exec bash -c <script> bash <slug> <file>...`: the names are positional
// arguments (never interpolated into the script). Every directory used must be a real directory
// of ours, so a planted link is refused rather than written through. ---
const DIRS =
  'cache="$HOME/.cache"; [ "${HOME#/}" != "$HOME" ] || exit 5; ' +
  'case "$1" in ""|.*|*/*) exit 5;; esac; ' + // one path segment (main passes secrets.workspaceSlug)
  'app="$cache/wsl-workbench"; root="$app/tasks"; dir="$root/$1"; ';
const NO_LINKS = '[ ! -L "$app" ] && [ ! -L "$root" ] && [ ! -L "$dir" ] || exit 5; ';

// stdin → <dir>/<file>, replaced in one step so a reader never sees half a file. Prints the path.
const WRITE_SCRIPT =
  `set -e; umask 077; ${DIRS}${NO_LINKS}` +
  'mkdir -p "$dir"; ' +
  NO_LINKS +
  '[ -O "$app" ] && [ -O "$root" ] && [ -O "$dir" ] || exit 5; ' +
  'chmod 700 "$app" "$root" "$dir"; ' +
  'tmp=$(mktemp "$dir/.tmp.XXXXXX"); trap \'rm -f -- "$tmp"\' EXIT; ' +
  'cat > "$tmp"; mv -fT -- "$tmp" "$dir/$2"; ' +
  'printf "%s" "$dir/$2"';

// Remove the files of panels that no longer exist: every *.json in the workspace's directory whose
// name isn't one of the arguments after the slug. The directory goes with its last file.
const PRUNE_SCRIPT =
  `${DIRS}${NO_LINKS}[ -d "$dir" ] || exit 0; [ -O "$app" ] && [ -O "$root" ] && [ -O "$dir" ] || exit 5; shift; ` +
  'for f in "$dir"/*.json; do [ -f "$f" ] && [ ! -L "$f" ] || continue; n=${f##*/}; keep=0; ' +
  'for k in "$@"; do [ "$k" = "$n" ] && keep=1; done; ' +
  '[ "$keep" = 1 ] || rm -f -- "$f" || rc=6; done; ' +
  'rmdir -- "$dir" 2>/dev/null; exit "${rc:-0}"';

function writeArgs(distro, slug, file) {
  return ['-d', distro, '--exec', 'bash', '-c', WRITE_SCRIPT, 'bash', slug, file];
}
function pruneArgs(distro, slug, keepFiles = []) {
  return ['-d', distro, '--exec', 'bash', '-c', PRUNE_SCRIPT, 'bash', slug, ...keepFiles];
}

module.exports = { FORMAT, VERSION, ITEMS_MAX, exportFileName, parseWrittenPath, exportItem, snapshot, writeArgs, pruneArgs, WRITE_SCRIPT, PRUNE_SCRIPT };
