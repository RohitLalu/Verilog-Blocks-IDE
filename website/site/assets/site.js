// Highlight the visitor's system and aim the main download button at its installer. The download links are fixed URLs
// (releases/latest/download/<file>): no API call, so no rate limit, and they work without JavaScript.
(() => {
  const p = (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent).toLowerCase();
  const phone = /android|iphone|ipad/i.test(navigator.userAgent);      // no desktop build to offer
  const os = phone ? null : p.includes('mac') ? 'mac' : p.includes('win') ? 'win' : p.includes('linux') ? 'linux' : null;
  if (!os) return;
  document.querySelectorAll(`.dl[data-os="${os}"]`).forEach(c => c.classList.add('here'));
  const hero = document.getElementById('hero-download'), file = document.querySelector(`[data-asset="${{ mac: 'dmg', win: 'exe', linux: 'appimage' }[os]}"]`);
  if (hero && file) { hero.href = file.href; hero.textContent = `Download for ${{ mac: 'macOS', win: 'Windows', linux: 'Linux' }[os]}`; }
})();

// Developer notes: banners from notes.json (homepage only). Plain text; a link must be https:// or a page of this site.
(async () => {
  const box = document.getElementById('dev-notes');
  if (!box) return;
  let notes;
  try { notes = (await (await fetch('notes.json', { cache: 'no-cache' })).json()).notes; } catch { return; }
  if (!Array.isArray(notes)) return;
  for (const n of notes) {
    if (!n || typeof n.text !== 'string' || !n.text.trim()) continue;
    const el = document.createElement('div');
    el.className = `dev-note ${['warn', 'error'].includes(n.level) ? n.level : 'info'}`;
    el.setAttribute('role', n.level === 'error' ? 'alert' : 'status');
    if (n.date) { const t = document.createElement('time'); t.textContent = String(n.date); el.append(t); }
    el.append(n.text);
    if (typeof n.link === 'string' && /^(https:\/\/|[\w][\w./#-]*$)/.test(n.link)) {
      const a = document.createElement('a'); a.href = n.link; a.textContent = 'More →'; el.append(a);
    }
    box.append(el);
  }
  box.hidden = !box.children.length;
})();
