'use strict';
const express  = require('express');
const path     = require('path');
const fs       = require('fs');
const { spawnSync } = require('child_process');
const { toolStatus } = require('./toolStatus.js');
const { runCocotb } = require('./cocotbRunner.js');
const { runFormal } = require('./formalRunner.js');
const { runSimulation } = require('./simRunner.js');
const { runSynthesis } = require('./synthRunner.js');
const { runAtpg } = require('./atpgRunner.js');
const { findLiberty, findFile, customPdkEntries, checkCustomLiberty } = require('./pdkFiles.js');
const { safeId, projectDir, safeName, resolveInside, insideAnyRoot, sanitizePrefs } = require('./pathSafe.js');
const { guards, resolveHost, isLoopbackHost } = require('./security.js');

const app      = express();
const PORT     = process.env.PORT || 3000;
const APP_ROOT = path.join(__dirname, '..');

// VBIDE_DATA_DIR relocates everything the app WRITES (projects, outputs, prefs).
const DATA = process.env.VBIDE_DATA_DIR ? path.resolve(process.env.VBIDE_DATA_DIR) : null;
const DIRS = {
  dist:       path.join(APP_ROOT, 'dist'),
  pdk:        path.join(APP_ROOT, 'pdk'),
  projects:   DATA ? path.join(DATA, 'projects')    : path.join(APP_ROOT, 'projects'),
  synthesis:  DATA ? path.join(DATA, 'synthesis')   : path.join(APP_ROOT, 'synthesis', 'output'),
  userBlocks: DATA ? path.join(DATA, 'user-blocks') : path.join(APP_ROOT, 'pdk', 'user-blocks'),
  atpg:       DATA ? path.join(DATA, 'atpg')        : path.join(APP_ROOT, 'atpg'),
};
Object.values(DIRS).forEach(d => fs.mkdirSync(d, { recursive: true }));

const PREFS_FILE = path.join(DATA || APP_ROOT, '.vbide-prefs.json');

// No CORS: the API only answers the page it serves (see security.js).
app.use(guards());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(DIRS.dist));
app.use('/pdk', express.static(DIRS.pdk));

const readJSON  = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJSON = (p, d) => fs.writeFileSync(p, JSON.stringify(d, null, 2));
const exists    = p => { try { return fs.existsSync(p); } catch { return false; } };
const loadPrefs = () => { try { return readJSON(PREFS_FILE); } catch { return {}; } };

const ENV_PDK = {
  sky130: process.env.SKY130_PDK_ROOT || '',
  gf180:  process.env.GF180_PDK_ROOT  || '',
  ihp130: process.env.IHP130_PDK_ROOT || '',
};

// ── PDK ───────────────────────────────────────────────────────────────────────
app.get('/api/pdk/list', (req, res) => {
  try {
    const reg = readJSON(path.join(DIRS.pdk, 'pdk-registry.json'));
    reg.forEach(p => { if (ENV_PDK[p.id]) p.detectedPath = ENV_PDK[p.id]; });
    res.json([...reg, ...customPdkEntries(loadPrefs())]);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/pdk/cells-manifest/:id', (req, res) => {
  const p = resolveInside(DIRS.pdk, safeId(req.params.id, 'PDK id'), 'cells-manifest.json');
  if (!exists(p)) return res.status(404).json({ error: 'Not found' });
  res.json(readJSON(p));
});
app.post('/api/pdk/validate-path', (req, res) => {
  const { pdkId, rootPath, libPath } = req.body || {};
  if (libPath !== undefined) return res.json(checkCustomLiberty(rootPath, libPath));
  if (typeof rootPath !== 'string' || !rootPath || !exists(rootPath)) return res.json({ ok: false, error: 'Path does not exist' });
  try { if (!fs.statSync(rootPath).isDirectory()) return res.json({ ok: false, error: 'Path is not a folder' }); } catch { return res.json({ ok: false, error: 'Path does not exist' }); }
  const expected = {
    sky130: ['sky130_fd_sc_hd.v', 'sky130_fd_sc_hd__tt_025C_1v80.lib'],
    gf180:  ['gf180mcu_fd_sc_mcu7t5v0.v'],
    ihp130: ['sg13g2_stdcell.v'],
  };
  const found = {};
  (expected[pdkId] || []).forEach(f => { const h = findFile(rootPath, f, 4); if (h) found[f] = h; });
  res.json({ ok: true, found, liberty: findLiberty(pdkId, rootPath) });
});
app.post('/api/pdk/read-lib', (req, res) => {
  // Only Liberty files inside a configured PDK folder (symlinks resolved) — never arbitrary files.
  const { libPath } = req.body || {};
  if (typeof libPath !== 'string' || !libPath.toLowerCase().endsWith('.lib')) return res.status(400).json({ ok: false, error: 'Only Liberty (.lib) files can be read.' });
  const roots = [...Object.values(ENV_PDK), ...Object.values(loadPrefs().pdkPaths || {})];
  if (!insideAnyRoot(libPath, roots)) return res.status(403).json({ ok: false, error: 'That file is not inside a configured PDK folder.' });
  try {
    if (fs.statSync(libPath).size > 50 * 1024 * 1024) return res.json({ ok: false, error: '>50MB' });
    res.json({ ok: true, content: fs.readFileSync(libPath, 'utf8') });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

// ── Prefs ─────────────────────────────────────────────────────────────────────
app.get('/api/prefs', (req, res) => {
  const prefs = loadPrefs();
  if (!prefs.pdkPaths) prefs.pdkPaths = {};
  Object.entries(ENV_PDK).forEach(([id, p]) => { if (p && !prefs.pdkPaths[id]) prefs.pdkPaths[id] = p; });
  res.json(prefs);
});
app.post('/api/prefs', (req, res) => {
  try { writeJSON(PREFS_FILE, { ...loadPrefs(), ...sanitizePrefs(req.body) }); res.json({ ok: true }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ── Projects ──────────────────────────────────────────────────────────────────
app.get('/api/project/list', (req, res) => {
  try {
    const dirs = fs.readdirSync(DIRS.projects).filter(f => {
      try { return fs.statSync(path.join(DIRS.projects, f)).isDirectory(); } catch { return false; }
    });
    res.json(dirs);
  } catch { res.json([]); }
});
app.post('/api/project/save', (req, res) => {
  try {
    const { name, graph, verilog, testbench, meta } = req.body;
    const dir = projectDir(DIRS.projects, name); fs.mkdirSync(dir, { recursive: true });
    writeJSON(path.join(dir, 'graph.json'), graph);
    fs.writeFileSync(path.join(dir, 'top.v'), verilog || '');
    if (testbench) fs.writeFileSync(path.join(dir, 'top_tb.v'), testbench);
    if (meta) writeJSON(path.join(dir, 'meta.json'), meta);
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.get('/api/project/load/:name', (req, res) => {
  try {
    const dir = projectDir(DIRS.projects, req.params.name);
    if (!exists(path.join(dir, 'graph.json'))) return res.status(404).json({ error: 'Not found' });
    res.json({
      graph:     readJSON(path.join(dir, 'graph.json')),
      verilog:   exists(path.join(dir, 'top.v'))     ? fs.readFileSync(path.join(dir, 'top.v'), 'utf8') : '',
      testbench: exists(path.join(dir, 'top_tb.v'))  ? fs.readFileSync(path.join(dir, 'top_tb.v'), 'utf8') : '',
      meta:      exists(path.join(dir, 'meta.json')) ? readJSON(path.join(dir, 'meta.json')) : {},
    });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/project/export-as-block', (req, res) => {
  try {
    const { name, blockMeta } = req.body;
    const topV = path.join(projectDir(DIRS.projects, name), 'top.v');
    fs.mkdirSync(DIRS.userBlocks, { recursive: true });
    const verilog = exists(topV) ? fs.readFileSync(topV, 'utf8') : '';
    writeJSON(resolveInside(DIRS.userBlocks, `${safeName(name, 'block name')}.json`), { ...blockMeta, verilogCode: verilog });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.get('/api/project/user-blocks', (req, res) => {
  try {
    fs.mkdirSync(DIRS.userBlocks, { recursive: true });
    const blocks = fs.readdirSync(DIRS.userBlocks)
      .filter(f => f.endsWith('.json'))
      .map(f => { try { return readJSON(path.join(DIRS.userBlocks, f)); } catch { return null; } })
      .filter(Boolean);
    res.json(blocks);
  } catch { res.json([]); }
});

// ── Yosys Synthesis ───────────────────────────────────────────────────────────
// Maps onto the selected PDK's real cells via its Liberty library. Refuses (needsPdkPath)
// when the library can't be found — see synthRunner.js.
app.post('/api/yosys/synth', async (req, res) => {
  const { projectName, verilog, pdkRoot, pdkId, libPath } = req.body;
  // a licensed PDK's Liberty file: only from a configured PDK folder, like /api/pdk/read-lib
  if (libPath !== undefined && !insideAnyRoot(libPath, [...Object.values(ENV_PDK), ...Object.values(loadPrefs().pdkPaths || {})]))
    return res.status(403).json({ ok: false, output: 'That Liberty file is not inside a configured PDK folder.' });
  try {
    res.json(await runSynthesis({
      projDir: projectDir(DIRS.projects, projectName || 'tmp'),
      outDir:  DIRS.synthesis,
      verilog, pdkId, pdkRoot: pdkRoot || ENV_PDK[pdkId] || '', libPath,
    }));
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message, output: e.message }); }
});

// ── iverilog Simulation ───────────────────────────────────────────────────────
// Returns VCD directly in the response — UI auto-opens the web VCD viewer.
// The run itself lives in simRunner.js (shared with the Electron main process).
app.post('/api/sim/run', async (req, res) => {
  const { projectName, verilog, testbench } = req.body;
  try {
    const simDir = path.join(projectDir(DIRS.projects, projectName || 'tmp'), 'sim');
    res.json(await runSimulation({ simDir, verilog, testbench }));
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message, output: e.message, vcd: null }); }
});

// ── cocotb (Python testbenches; runs the user's own Python test) ──────────────
app.post('/api/cocotb/run', async (req, res) => {
  const { projectName, verilog, testPy } = req.body;
  try {
    res.json(await runCocotb({ dir: path.join(projectDir(DIRS.projects, projectName || 'tmp'), 'cocotb'), verilog, testPy }));
  } catch (e) { res.status(e.status || 500).json({ ok: false, output: e.message }); }
});

// ── Formal verification (SymbiYosys) ─────────────────────────────────────────
app.post('/api/formal/run', async (req, res) => {
  const { projectName, verilog, props, mode, depth } = req.body;
  try {
    res.json(await runFormal({ dir: path.join(projectDir(DIRS.projects, projectName || 'tmp'), 'formal'), verilog, props, mode, depth }));
  } catch (e) { res.status(e.status || 500).json({ ok: false, status: 'ERROR', output: e.message }); }
});

// ── ATPG (atalanta) ───────────────────────────────────────────────────────────
// Flow: Verilog → Yosys (techmap + write_json) → bench converter (JS) → atalanta. See atpgRunner.js.
app.post('/api/atpg/run', async (req, res) => {
  try {
    const { projectName, verilog } = req.body || {};
    res.json(await runAtpg({
      projDir: projectDir(DIRS.projects, projectName || 'tmp_atpg'),   // a bad name throws -> 400 below
      outDir: DIRS.atpg, verilog,
    }));
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message, output: e.message }); }
});

// Serve generated bench file for download
app.get('/api/atpg/download/bench', (req, res) => {
  const f = path.join(DIRS.atpg, 'top.bench');
  if (!exists(f)) return res.status(404).json({ error: 'Run ATPG first.' });
  res.download(f, 'top.bench');
});

// ── Tools: what the Tools window shows ───────────────────────────────────────
app.get('/api/tools/status', (req, res) => res.json(toolStatus()));

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  const toolVersion = (tool, flag) => {
    try {
      const r = spawnSync(tool, [flag]);
      const out = (r.stdout?.toString() || r.stderr?.toString() || '').split('\n')[0].trim();
      return (r.status === 0 || out) ? (out || 'ok') : 'not found';
    } catch { return 'not found'; }
  };
  res.json({
    status: 'ok', mode: 'docker',
    tools: {
      yosys:    toolVersion('yosys',    '-V'),
      iverilog: toolVersion('iverilog', '-V'),
      gtkwave:  toolVersion('gtkwave',  '--version'),
      atalanta: toolVersion('atalanta', '--help'),   // atalanta exits 1 but prints version line
    },
    pdkEnv: ENV_PDK,
    projectsDir: DIRS.projects,
    atpgDir: DIRS.atpg,
  });
});

app.use('/api', (req, res) => res.status(404).json({ error: `Unknown API route: ${req.method} ${req.path}` }));

// ── SPA fallback ──────────────────────────────────────────────────────────────
app.get('*', (req, res) => {
  const i = path.join(DIRS.dist, 'index.html');
  if (exists(i)) res.sendFile(i);
  else res.status(503).send('<h2>VerilogBlocks — run npm run build first</h2>');
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ ok: false, error: err.message, output: err.message });
});

// Listen only when run directly (node server/server.js), so tests can mount `app` themselves.
if (require.main === module) {
  const HOST = resolveHost();
  app.listen(PORT, HOST, () => {
    console.log(`\n  ⬡  VerilogBlocks IDE  →  http://localhost:${PORT}\n`);
    if (!isLoopbackHost(HOST)) {
      console.log(`  ⚠  Listening on ${HOST}: anyone who can reach this port can read and write projects.`);
      console.log('     Only do this on a trusted network. Allow hostnames with VBIDE_ALLOWED_HOSTS.\n');
    }
    console.log(`  PDK  sky130 → ${ENV_PDK.sky130 || 'not set'}`);
    console.log(`  PDK  gf180  → ${ENV_PDK.gf180  || 'not set'}`);
    console.log(`  ATPG atpg dir → ${DIRS.atpg}`);
    const atpgOk = spawnSync('atalanta', ['--help']).pid;
    console.log(`  ATPG atalanta → ${atpgOk ? 'ready' : 'not found (rebuild image)'}\n`);
  });
}

module.exports = { app, DIRS };
