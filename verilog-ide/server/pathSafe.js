'use strict';
// Input validation shared by the HTTP server and the Electron main process.
// Everything a client sends that becomes a file path, or is persisted, goes through here.
const fs = require('fs');
const path = require('path');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Letters/digits first, then letters, digits, space, _ - . ( ). No separators, no "..", no
// trailing dot/space, so a name can only ever be ONE path segment.
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.()-]{0,99}$/u;

function safeName(name, what = 'name') {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.includes('..') || /[. ]$/.test(name)) {
    throw new HttpError(400, `Invalid ${what}: use letters, digits, spaces, "_", "-", "." or parentheses (max 100 characters, no slashes).`);
  }
  return name;
}

// path.resolve(base, ...parts), refusing anything that lands outside `base`.
function resolveInside(base, ...parts) {
  const root = path.resolve(base);
  const full = path.resolve(root, ...parts);
  if (full !== root && !full.startsWith(root + path.sep)) throw new HttpError(400, 'Path escapes its directory.');
  return full;
}

const projectDir = (projectsDir, name) => resolveInside(projectsDir, safeName(name, 'project name'));

// True if `file` really lives under one of `roots` once symlinks are resolved.
function insideAnyRoot(file, roots) {
  let real;
  try { real = fs.realpathSync(file); } catch { return false; }
  return roots.filter(Boolean).some(r => {
    try { const rr = fs.realpathSync(r); return real === rr || real.startsWith(rr + path.sep); }
    catch { return false; }
  });
}

const ID_RE = /^[a-z0-9_]{1,32}$/i;
const CUSTOM_ID = /^custom_[a-z0-9_]{1,24}$/;
const safeId = (id, what = 'id') => { if (typeof id !== 'string' || !ID_RE.test(id)) throw new HttpError(400, `Invalid ${what}.`); return id; };

// Only known preference keys are persisted; anything else is dropped.
function sanitizePrefs(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new HttpError(400, 'Preferences must be an object.');
  const out = {};
  if ('pdkPaths' in p) {
    const pp = p.pdkPaths;
    if (!pp || typeof pp !== 'object' || Array.isArray(pp)) throw new HttpError(400, 'pdkPaths must be an object.');
    out.pdkPaths = {};
    for (const [id, v] of Object.entries(pp)) {
      if (!ID_RE.test(id)) continue;
      if (typeof v !== 'string' || v.length > 4096 || v.includes('\0')) throw new HttpError(400, `Invalid path for ${id}.`);
      out.pdkPaths[id] = v;
    }
  }
  if (typeof p.lastPDK === 'string' && ID_RE.test(p.lastPDK)) out.lastPDK = p.lastPDK;
  // Licensed PDKs the user added: name, vendor and the Liberty file (its folder is pdkPaths[id])
  if ('customPdks' in p) {
    if (!Array.isArray(p.customPdks) || p.customPdks.length > 20) throw new HttpError(400, 'customPdks must be a list of at most 20.');
    const text = (v, n, what) => { if (typeof v !== 'string' || !v.trim() || v.length > n || /[\0\r\n]/.test(v)) throw new HttpError(400, `Invalid ${what}.`); return v.trim(); };
    out.customPdks = p.customPdks.map(c => {
      if (!c || typeof c.id !== 'string' || !CUSTOM_ID.test(c.id)) throw new HttpError(400, 'Invalid licensed PDK id.');
      const libPath = text(c.libPath, 4096, 'Liberty file path');
      if (!/\.lib$/i.test(libPath)) throw new HttpError(400, 'The Liberty file must end in .lib.');
      return { id: c.id, name: text(c.name, 80, 'PDK name'), vendor: text(c.vendor, 80, 'vendor name'), libPath };
    });
  }
  // Per PDK: may the local tutor read its data? Both statements must be true to count; `at` records when they were given.
  if ('tutorConsent' in p) {
    const tc = p.tutorConsent;
    if (!tc || typeof tc !== 'object' || Array.isArray(tc)) throw new HttpError(400, 'tutorConsent must be an object.');
    out.tutorConsent = {};
    for (const [id, c] of Object.entries(tc)) {
      if (!ID_RE.test(id) || !c || typeof c !== 'object') continue;
      out.tutorConsent[id] = { allow: c.allow === true, nda: c.nda === true, at: typeof c.at === 'string' && c.at.length <= 40 ? c.at : null };
    }
  }
  return out;
}

module.exports = { HttpError, safeName, safeId, resolveInside, projectDir, insideAnyRoot, sanitizePrefs };
