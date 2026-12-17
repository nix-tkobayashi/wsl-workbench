// Secret key rules shared by the main process (secrets.js) and the renderer's edit dialog: a key
// becomes a file name in WSL, so only [A-Za-z0-9._-], 1–64 characters, and never "." or "..".
// Also the list order logic both sides use when a row is dragged to another place.
(function () {
  const KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
  function isValidKey(key) {
    return typeof key === 'string' && KEY_RE.test(key) && key !== '.' && key !== '..';
  }
  // `keys` with `key` moved in front of `beforeKey` (null = to the end), or null when either is not in
  // the list (it changed meanwhile).
  function moveKey(keys, key, beforeKey = null) {
    if (!keys.includes(key) || (beforeKey !== null && !keys.includes(beforeKey))) return null;
    if (key === beforeKey) return [...keys];
    const rest = keys.filter((k) => k !== key);
    rest.splice(beforeKey === null ? rest.length : rest.indexOf(beforeKey), 0, key);
    return rest;
  }
  const secretKeys = { isValidKey, moveKey };
  if (typeof module !== 'undefined' && module.exports) module.exports = secretKeys;
  if (typeof window !== 'undefined') window.secretKeys = secretKeys;
})();
