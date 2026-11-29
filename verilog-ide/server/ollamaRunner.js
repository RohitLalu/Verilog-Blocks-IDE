'use strict';
// The tutor's model runtime. The desktop app brings its own Ollama (resources/tools/ollama, from `npm run fetch-tools`) and
// starts it on demand on Ollama's usual address, so the UI talks to it exactly as to an Ollama the user installed. An Ollama
// that is already running there (the user's own) is used as it is. Models go to the app's data folder, not ~/.ollama.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HOST = '127.0.0.1:11434';
const BIN = { darwin: ['ollama'], linux: ['bin/ollama', 'ollama'], win32: ['ollama.exe'] };

// The bundled binary under toolsDir, or null
function bundledOllama(toolsDir, platform = process.platform) {
  if (!toolsDir) return null;
  return (BIN[platform] || []).map(b => path.join(toolsDir, 'ollama', b)).find(f => fs.existsSync(f)) || null;
}

const answers = () => fetch(`http://${HOST}/api/version`).then(r => r.ok, () => false);

let child = null;
// { ok, started, external } once Ollama answers; { ok:false, error } otherwise
async function ensureOllama({ toolsDir, modelsDir, timeoutMs = 30000 }) {
  if (await answers()) return { ok: true, external: !child };
  const bin = bundledOllama(toolsDir);
  if (!bin) return { ok: false, error: 'This build has no bundled Ollama (run `npm run fetch-tools`), and none is running.' };
  if (!child) {
    fs.mkdirSync(modelsDir, { recursive: true });
    child = spawn(bin, ['serve'], { env: { ...process.env, OLLAMA_HOST: HOST, OLLAMA_MODELS: modelsDir }, stdio: 'ignore', windowsHide: true });
    child.on('exit', () => { child = null; });
    child.on('error', () => { child = null; });
  }
  for (let t = 0; t < timeoutMs; t += 300) {
    await new Promise(r => setTimeout(r, 300));
    if (await answers()) return { ok: true, started: true };
    if (!child) break;                                   // it exited: port taken by something else, or it can't run here
  }
  return { ok: false, error: 'The bundled Ollama did not start.' };
}

// On app quit. Ollama stops the model runners it started.
function stopOllama() { if (child) { child.kill(); child = null; } }

module.exports = { ensureOllama, stopOllama, bundledOllama, HOST };
