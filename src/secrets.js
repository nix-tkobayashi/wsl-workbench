// Per-workspace secrets (key = file name, value = file contents). Values are stored encrypted by
// the OS (Electron safeStorage → DPAPI on Windows) under the app's userData — never inside the
// workspace, so nothing can be committed by mistake. A CLI in the terminal reads a secret through
// a plaintext copy the app writes into WSL tmpfs (/run/user/<uid>/wb-secrets/<workspace>/<key>,
// 0600 in a 0700 dir) on request; those copies are removed when the app quits.
//
// Kept free of Electron so it can be unit-tested: encryption and the wsl.exe runner are injected.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { isValidKey, moveKey } = require('./secret-keys');

const MAX_VALUE_BYTES = 1024 * 1024;

function workspaceId(ws) {
  return crypto.createHash('sha256').update(`${ws.distro}:${ws.wslPath}`).digest('hex').slice(0, 16);
}

// Directory name of a workspace's copies in WSL: readable (the folder name) plus a hash so two
// workspaces with the same folder name never share files. Fixed for a workspace, so a path handed
// to a CLI before an app restart still works after it (the copy is re-created on open).
function workspaceSlug(ws) {
  const base = String(ws.wslPath || '').split('/').filter(Boolean).pop() || 'root';
  const clean = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 40) || 'root';
  return `${clean}-${workspaceId(ws)}`;
}

class SecretStore {
  // dir: where the encrypted store files live. encrypt(string) → Buffer, decrypt(Buffer) → string,
  // available() → whether OS encryption can be used (without it nothing is saved).
  constructor({ dir, encrypt, decrypt, available }) {
    this.dir = dir;
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    this.available = available;
  }

  file(ws) { return path.join(this.dir, `${workspaceId(ws)}.json`); }

  load(ws) {
    const empty = { workspace: { distro: ws.distro, wslPath: ws.wslPath }, items: [], tombstones: [], share: null, pendingRemovals: [] };
    try {
      const data = JSON.parse(fs.readFileSync(this.file(ws), 'utf8'));
      return {
        ...empty,
        items: Array.isArray(data.items) ? data.items.filter((i) => i && isValidKey(i.key) && typeof i.value === 'string') : [],
        tombstones: Array.isArray(data.tombstones) ? data.tombstones.filter((d) => d && isValidKey(d.key)) : [],
        share: data.share && isValidKey(data.share.name) ? { name: data.share.name } : null,
        pendingRemovals: Array.isArray(data.pendingRemovals) ? data.pendingRemovals.filter(isValidKey) : []
      };
    } catch {
      return empty;
    }
  }

  save(ws, data) {
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.file(ws);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  list(ws) {
    return this.load(ws).items.map((i) => ({ key: i.key, materialized: !!i.materialized }));
  }

  // Keys whose decrypted value satisfies `test` (one read of the store; an entry that can't be
  // decrypted simply doesn't match).
  keysWhere(ws, test) {
    const keys = new Set();
    for (const i of this.load(ws).items) {
      try { if (test(this.decrypt(Buffer.from(i.value, 'base64')))) keys.add(i.key); } catch {}
    }
    return keys;
  }

  has(ws, key) { return this.load(ws).items.some((i) => i.key === key); }

  get(ws, key) {
    const item = this.load(ws).items.find((i) => i.key === key);
    if (!item) return null;
    return this.decrypt(Buffer.from(item.value, 'base64'));
  }

  // Add or update. `previousKey` renames an existing entry (keeping its materialized flag).
  // Returns { ok, error?, renamedFrom?, materialized? }.
  // Whether set() would accept this update: { ok } or { ok: false, error }.
  validate(ws, { key, value, previousKey = null }) {
    if (!this.available()) return { ok: false, error: 'unavailable' };
    if (!isValidKey(key)) return { ok: false, error: 'invalid-key' };
    if (typeof value !== 'string') return { ok: false, error: 'invalid-value' };
    if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) return { ok: false, error: 'too-large' };
    const keys = this.load(ws).items.map((i) => i.key);
    if (previousKey && !keys.includes(previousKey)) return { ok: false, error: 'not-found' };
    if ((!previousKey || previousKey !== key) && keys.includes(key)) return { ok: false, error: 'duplicate' };
    return { ok: true };
  }

  set(ws, { key, value, previousKey = null }, now = Date.now()) {
    const check = this.validate(ws, { key, value, previousKey });
    if (!check.ok) return check;
    const data = this.load(ws);
    const fromKey = previousKey && previousKey !== key ? previousKey : null;
    const enc = this.encrypt(value).toString('base64');
    const idx = data.items.findIndex((i) => i.key === (previousKey || key));
    // A copy still waiting for removal (key deleted elsewhere) is taken over by the re-added key.
    const takeover = data.pendingRemovals.includes(key);
    let materialized = takeover;
    if (idx >= 0) {
      materialized = !!data.items[idx].materialized || takeover;
      data.items[idx] = { key, value: enc, materialized, updatedAt: now };
    } else {
      data.items.push({ key, value: enc, materialized, updatedAt: now });
    }
    // A rename deletes the old key (so a shared copy drops it too); the new key is live again.
    data.tombstones = data.tombstones.filter((d) => d.key !== key && d.key !== fromKey);
    if (fromKey) data.tombstones.push({ key: fromKey, deletedAt: now });
    data.pendingRemovals = data.pendingRemovals.filter((k) => k !== key);
    this.save(ws, data);
    return { ok: true, renamedFrom: fromKey, materialized };
  }

  remove(ws, key, now = Date.now()) {
    const data = this.load(ws);
    const before = data.items.length;
    data.items = data.items.filter((i) => i.key !== key);
    if (data.items.length === before) return false;
    data.tombstones = data.tombstones.filter((d) => d.key !== key);
    data.tombstones.push({ key, deletedAt: now });
    this.save(ws, data);
    return true;
  }

  // Put an entry in front of another one (beforeKey null = last). The order of `items` is the order
  // shown; it is a local matter, so no timestamp changes and nothing is synced.
  // Returns the keys in their new order, or null when one of the two no longer exists.
  move(ws, key, beforeKey = null) {
    const data = this.load(ws);
    const before = data.items.map((i) => i.key);
    const keys = moveKey(before, key, beforeKey);
    if (!keys) return null;
    if (keys.some((k, n) => k !== before[n])) {
      const byKey = new Map(data.items.map((i) => [i.key, i]));
      data.items = keys.map((k) => byKey.get(k));
      this.save(ws, data);
    }
    return keys;
  }

  // --- Sharing (src/secret-sync.js) ---

  shareName(ws) { const s = this.load(ws).share; return s ? s.name : null; }

  setShareName(ws, name) {
    const data = this.load(ws);
    data.share = name ? { name } : null;
    this.save(ws, data);
  }

  // Plaintext entries for merging: { items: [{ key, value, updatedAt }], tombstones }.
  // Throws when a value can't be decrypted (the caller then doesn't sync at all).
  exportPlain(ws) {
    const data = this.load(ws);
    return {
      items: data.items.map((i) => ({ key: i.key, value: this.decrypt(Buffer.from(i.value, 'base64')), updatedAt: i.updatedAt || 0 })),
      tombstones: data.tombstones.map((d) => ({ key: d.key, deletedAt: d.deletedAt || 0 }))
    };
  }

  // Replace the entries with a merge result, keeping each kept key's materialized flag (a local
  // matter) and this PC's order; keys new here go last. Returns the keys whose value changed and the
  // keys that were removed.
  applyMerged(ws, merged) {
    const data = this.load(ws);
    const old = this.exportPlain(ws);
    const oldByKey = new Map(old.items.map((i) => [i.key, i]));
    const flags = new Map(data.items.map((i) => [i.key, !!i.materialized]));
    // A key whose copy is still waiting for removal and comes back: that copy is handed out again
    // and must get the new value (not be forgotten with the stale one still readable).
    for (const key of data.pendingRemovals) if (!flags.has(key)) flags.set(key, true);
    const changed = [];
    const position = new Map(data.items.map((i, n) => [i.key, n]));
    const rank = (i) => (position.has(i.key) ? position.get(i.key) : position.size);
    data.items = [...merged.items].sort((x, y) => rank(x) - rank(y)).map((i) => {
      const prev = oldByKey.get(i.key);
      if (prev && prev.value === i.value && (prev.updatedAt || 0) === i.updatedAt) {
        return data.items.find((x) => x.key === i.key);
      }
      if (!prev || prev.value !== i.value) changed.push(i.key);
      return { key: i.key, value: this.encrypt(i.value).toString('base64'), materialized: flags.get(i.key) || false, updatedAt: i.updatedAt };
    });
    const live = new Set(merged.items.map((i) => i.key));
    const removed = old.items.map((i) => i.key).filter((k) => !live.has(k));
    data.tombstones = merged.tombstones.map((d) => ({ key: d.key, deletedAt: d.deletedAt }));
    // A key deleted elsewhere whose copy was handed out here: its copy must still be removed. Kept on
    // disk until that succeeds, so an app restart while WSL / the host is unreachable doesn't lose it.
    const pend = new Set(data.pendingRemovals);
    for (const key of removed) if (flags.get(key)) pend.add(key);
    for (const key of live) pend.delete(key);
    data.pendingRemovals = [...pend];
    this.save(ws, data);
    return { changed, removed: removed.map((key) => ({ key, materialized: flags.get(key) || false })) };
  }

  // Keys whose handed-out copy is still to be removed (see applyMerged).
  pendingRemovals(ws) { return this.load(ws).pendingRemovals; }

  clearPendingRemoval(ws, key) {
    const data = this.load(ws);
    if (!data.pendingRemovals.includes(key)) return;
    data.pendingRemovals = data.pendingRemovals.filter((k) => k !== key);
    this.save(ws, data);
  }

  setMaterialized(ws, key, on) {
    const data = this.load(ws);
    const item = data.items.find((i) => i.key === key);
    if (!item || !!item.materialized === on) return;
    item.materialized = on;
    this.save(ws, data);
  }
}

// --- WSL side: the plaintext copies. One bash script per operation, run as
// `wsl.exe -d <distro> --exec bash -c <script> bash <slug> <key>`; slug and key are validated
// above, and passed as positional args (never interpolated into the script). ---

// Prefer the per-user runtime dir (tmpfs, systemd); fall back to /dev/shm (tmpfs) when it's absent.
// Every directory we use must be owned by us, so a planted one is refused rather than written into.
const BASE_DIR =
  'uid=$(id -u); base=/run/user/$uid; ' +
  'if [ ! -d "$base" ] || [ ! -O "$base" ]; then base=/dev/shm/wslwb-$uid; fi; ' +
  'root="$base/wb-secrets"';

// Symlinks are refused at every level (-O follows them, so a planted link to a disk directory
// would otherwise pass), checked both before creating anything and after.
const NO_LINKS = '[ ! -L "$base" ] && [ ! -L "$root" ] && [ ! -L "$dir" ] || exit 5; ';
const MATERIALIZE_SCRIPT =
  `set -e; umask 077; ${BASE_DIR}; dir="$root/$1"; ` +
  NO_LINKS +
  'mkdir -p "$dir"; ' +
  NO_LINKS +
  '[ -O "$base" ] && [ -O "$root" ] && [ -O "$dir" ] || exit 5; ' +
  'chmod 700 "$base" "$root" "$dir"; ' +
  'tmp=$(mktemp "$dir/.tmp.XXXXXX"); trap \'rm -f -- "$tmp"\' EXIT; ' +
  'cat > "$tmp"; mv -fT -- "$tmp" "$dir/$2"; ' +
  'printf "%s" "$dir/$2"';

const REMOVE_SCRIPT =
  `${BASE_DIR}; dir="$root/$1"; ${NO_LINKS}f="$dir/$2"; rm -f -- "$f"; [ ! -e "$f" ] || exit 6; ` +
  'rmdir -- "$root/$1" 2>/dev/null; exit 0';
const REMOVE_ALL_SCRIPT = `${BASE_DIR}; [ ! -L "$base" ] && [ ! -L "$root" ] || exit 5; rm -rf -- "$root"; exit 0`;

function materializeArgs(distro, slug, key) {
  return ['-d', distro, '--exec', 'bash', '-c', MATERIALIZE_SCRIPT, 'bash', slug, key];
}
function removeArgs(distro, slug, key) {
  return ['-d', distro, '--exec', 'bash', '-c', REMOVE_SCRIPT, 'bash', slug, key];
}
function removeAllArgs(distro) {
  return ['-d', distro, '--exec', 'bash', '-c', REMOVE_ALL_SCRIPT];
}

// The path printed by MATERIALIZE_SCRIPT, or null when the output isn't one of our paths.
function parseMaterializedPath(stdout, slug, key) {
  const p = String(stdout || '').trim();
  const suffix = `/wb-secrets/${slug}/${key}`;
  return p.startsWith('/') && p.endsWith(suffix) && !/[\x00-\x1f\x7f]/.test(p) ? p : null;
}

// Files in a workspace's legacy `.credentials/` directory that can be imported: regular files with a
// valid key name and a size within the value limit. `entries` are { name, isFile, size }.
function importableEntries(entries, existingKeys = []) {
  const taken = new Set(existingKeys);
  return entries
    .filter((e) => e && e.isFile && isValidKey(e.name) && e.size <= MAX_VALUE_BYTES && !taken.has(e.name))
    .map((e) => e.name)
    .sort();
}

module.exports = {
  SecretStore,
  isValidKey,
  workspaceId,
  workspaceSlug,
  materializeArgs,
  removeArgs,
  removeAllArgs,
  parseMaterializedPath,
  importableEntries,
  MAX_VALUE_BYTES,
  MATERIALIZE_SCRIPT,
  REMOVE_SCRIPT,
  REMOVE_ALL_SCRIPT
};
