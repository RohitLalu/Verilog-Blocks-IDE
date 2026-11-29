'use strict';
// Licensed (custom) PDKs: cells read from a Liberty file, the Verilog made from them, synthesis onto them, the prefs that
// hold them, and what the tutor may see. End-to-end steps need iverilog / yosys on PATH and are skipped otherwise.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { load } = require('./helpers/loadModule.js');
const { sanitizePrefs } = require('../server/pathSafe.js');
const { checkCustomLiberty, customPdkEntries } = require('../server/pdkFiles.js');
const { runSynthesis } = require('../server/synthRunner.js');

const FIX = path.join(__dirname, 'fixtures');
const LIB = path.join(FIX, 'sky130_mini.lib');
const { parseLibertyTree } = load('src/pdk/libertyParser.js');
const { libertyExpr, manifestFromLiberty } = load('src/pdk/libertyCells.js');
const { generateVerilog } = load('src/codegen/graphToVerilog.js');
const { buildContext, scrubNames } = load('src/lib/assistantContext.js');
const has = t => spawnSync(t, ['-V']).status === 0;

const manifest = manifestFromLiberty(parseLibertyTree(fs.readFileSync(LIB, 'utf8')), 'custom_demo');
const cell = name => manifest.cells.find(c => c.id === name);
const node = (id, c, instanceName) => ({ id, type: 'blockNode', position: { x: 0, y: 0 }, data: { ...c, instanceName, paramValues: {} } });

test('Liberty functions become Verilog: !, postfix \', implicit AND, ^, constants and precedence', () => {
  const p = { A: 'a', B: 'b', C: 'c' };
  assert.equal(libertyExpr('(!A) | (!B)', p), '(~a|~b)');
  assert.equal(libertyExpr("A B'", p), '(a&~b)');
  assert.equal(libertyExpr('A*B+C', p), '((a&b)|c)');
  assert.equal(libertyExpr('A^B&C', p), '((a^b)&c)');
  assert.equal(libertyExpr('!(A+1)', p), "~(a|1'b1)");
  assert.throws(() => libertyExpr('A & Z', p), /unknown name/);
  assert.throws(() => libertyExpr('A # B', p), /unsupported/);
});

test('cells, ports and behaviour come from the Liberty file; power pins are not ports', () => {
  assert.deepEqual(manifest.cells.map(c => c.id).sort(), ['sky130_fd_sc_hd__buf_1', 'sky130_fd_sc_hd__dfrtp_1', 'sky130_fd_sc_hd__dfxtp_1',
    'sky130_fd_sc_hd__inv_1', 'sky130_fd_sc_hd__nand2_1', 'sky130_fd_sc_hd__nor2_1']);
  const nand = cell('sky130_fd_sc_hd__nand2_1');
  assert.deepEqual(nand.ports, { inputs: [{ name: 'A', width: 1 }, { name: 'B', width: 1 }], outputs: [{ name: 'Y', width: 1 }] });
  assert.equal(nand.vtmpl, 'assign {{Y}}=(~{{A}}|~{{B}});');
  const ff = cell('sky130_fd_sc_hd__dfrtp_1');
  assert.equal(ff.category, 'sequential/flip_flops');
  assert.match(ff.vtmpl, /always @\(posedge \{\{CLK\}\} or negedge \{\{RESET_B\}\}\)\s+if\(!\{\{RESET_B\}\}\) begin \{\{Q\}\}<=1'b0; end\s+else begin \{\{Q\}\}<=\{\{D\}\}; end/);
});

test('cells without readable behaviour are left out', () => {
  const lib = `library (x) {
    cell (fill1) { area : 1; }
    cell (tri1) { pin (A) { direction : input; } pin (Z) { direction : output; function : "A"; three_state : "!EN"; } }
    cell (hidden) { dont_use : true; pin (A) { direction : input; } pin (Y) { direction : output; function : "!A"; } }
    cell (odd) { pin (A) { direction : input; } pin (Y) { direction : output; function : "A % 2"; } }
    cell (lat) { latch (IQ,IQN) { enable : "G"; data_in : "D"; } pin (D) { direction : input; } pin (G) { direction : input; }
                 pin (Q) { direction : output; function : "IQ"; } pin (QN) { direction : output; function : "IQN"; } }
  }`;
  const m = manifestFromLiberty(parseLibertyTree(lib), 'custom_x');
  assert.deepEqual(m.cells.map(c => c.id), ['lat']);
  assert.equal(m.cells[0].vtmpl, 'always @(*)\n        if({{G}}) begin {{Q}}<={{D}}; {{QN}}<=~({{D}}); end');
});

// a 2-bit shift register with an inverter: comb + sequential licensed cells in one design
const design = () => {
  const nodes = [node('n1', cell('sky130_fd_sc_hd__inv_1'), 'inv_a'), node('n2', cell('sky130_fd_sc_hd__dfrtp_1'), 'ff_a'),
    node('n3', cell('sky130_fd_sc_hd__nand2_1'), 'nd_a')];
  const edges = [{ id: 'e1', source: 'n1', sourceHandle: 'Y', target: 'n2', targetHandle: 'D' }, { id: 'e2', source: 'n2', sourceHandle: 'Q', target: 'n3', targetHandle: 'A' }];
  return generateVerilog(nodes, edges, 'demo', null).verilog;
};

test('the generated Verilog uses each cell\'s Liberty behaviour, with flip-flop outputs as regs', () => {
  const v = design();
  assert.match(v, /assign w_e1=~inv_a_A;/);
  assert.match(v, /reg\s+w_e2;/);
  assert.match(v, /always @\(posedge ff_a_CLK or negedge ff_a_RESET_B\)/);
  assert.doesNotMatch(v, /\{\{/);
});

test('that Verilog compiles and simulates', { skip: !has('iverilog') && 'iverilog not installed' }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vbide-lic-'));
  fs.writeFileSync(path.join(d, 'top.v'), design());
  const tb = `module tb; reg a=1, clk=0, rb=0, b=1; wire y; top t(.inv_a_A(a), .ff_a_CLK(clk), .ff_a_RESET_B(rb), .nd_a_B(b), .nd_a_Y(y));
    initial begin #1 $display("R%b", y); rb=1; a=0; #1 clk=1; #1 $display("C%b", y); $finish; end endmodule\n`;
  fs.writeFileSync(path.join(d, 'tb.v'), tb);
  assert.equal(spawnSync('iverilog', ['-o', 'sim', 'tb.v', 'top.v'], { cwd: d }).status, 0);
  const out = spawnSync('vvp', ['sim'], { cwd: d, encoding: 'utf8' }).stdout;
  assert.match(out, /R1/);   // reset: Q=0, NAND(0,1)=1
  assert.match(out, /C0/);   // clocked in ~0=1: NAND(1,1)=0
});

test('synthesis maps onto the licensed Liberty file', { skip: !has('yosys') && 'yosys not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vbide-lic-'));
  const r = await runSynthesis({ projDir: path.join(base, 'p'), outDir: path.join(base, 'o'), verilog: 'module top(input a, b, output y); assign y = ~(a & b); endmodule\n',
    pdkId: 'custom_demo', pdkRoot: FIX, libPath: LIB });
  assert.equal(r.ok, true, r.output);
  assert.ok(Object.keys(r.cells).every(t => t.startsWith('sky130_fd_sc_hd__')), JSON.stringify(r.cells));
});

test('the Liberty file must be a .lib inside the PDK folder', async () => {
  assert.equal(checkCustomLiberty(FIX, LIB).ok, true);
  assert.match(checkCustomLiberty(path.join(FIX, 'atpg'), LIB).error, /inside the PDK folder/);
  assert.match(checkCustomLiberty(FIX, path.join(FIX, 'README.md')).error, /Liberty/);
  const r = await runSynthesis({ projDir: '/tmp/x', outDir: '/tmp/y', verilog: '', pdkId: 'custom_demo', pdkRoot: path.join(FIX, 'atpg'), libPath: LIB });
  assert.equal(r.needsPdkPath, true);
  assert.equal(customPdkEntries({ customPdks: [{ id: 'custom_a', name: 'A', vendor: 'V', libPath: LIB }] })[0].custom, true);
});

test('prefs keep licensed PDKs and tutor consent, and refuse malformed ones', () => {
  const ok = sanitizePrefs({ customPdks: [{ id: 'custom_fab65', name: ' Fab 65 ', vendor: 'Fab', libPath: '/k/std.lib', extra: 1 }],
    tutorConsent: { custom_fab65: { allow: true, nda: 'yes', at: '2026-11-29T10:00:00Z' }, '../x': { allow: true } } });
  assert.deepEqual(ok.customPdks, [{ id: 'custom_fab65', name: 'Fab 65', vendor: 'Fab', libPath: '/k/std.lib' }]);
  assert.deepEqual(ok.tutorConsent, { custom_fab65: { allow: true, nda: false, at: '2026-11-29T10:00:00Z' } });
  assert.throws(() => sanitizePrefs({ customPdks: [{ id: 'sky130', name: 'a', vendor: 'b', libPath: '/a.lib' }] }), /id/);
  assert.throws(() => sanitizePrefs({ customPdks: [{ id: 'custom_a', name: 'a', vendor: 'b', libPath: '/etc/passwd' }] }), /\.lib/);
  assert.throws(() => sanitizePrefs({ customPdks: [{ id: 'custom_a', name: 'a\nb', vendor: 'b', libPath: '/a.lib' }] }), /name/);
});

test('without consent the tutor sees the circuit\'s shape, never cell names, timing, Verilog or logs', () => {
  const nodes = [node('n1', cell('sky130_fd_sc_hd__nand2_1'), 'sky130_fd_sc_hd__nand2_1_1'), node('n2', cell('sky130_fd_sc_hd__dfrtp_1'), 'ff')];
  const work = { nodes, verilog: 'module top; sky130_fd_sc_hd__nand2_1 x(); endmodule', pdkName: 'Fab 65', simOutput: 'sky130_fd_sc_hd__nand2_1 says hi', lastVCD: 'x',
    staResult: { clockPeriod: 10, criticalSlack: 8.765, violations: [], criticalPath: [{ netId: 'n', arrival: 1.234 }] },
    synthesisOutput: 'Chip area 12.5 sky130_fd_sc_hd__nand2_1', atpgResult: { ok: true, coverage: 100, vectors: 4 } };
  const open = buildContext(work), shut = buildContext({ ...work, confidential: true });
  assert.match(open, /sky130_fd_sc_hd__nand2_1/);
  for (const leak of [/sky130/, /8\.765/, /1\.234/, /12\.5/, /Fab 65/, /module top/, /says hi/]) assert.doesNotMatch(shut, leak);
  assert.match(shut, /1 x 2-input logic cell/);
  assert.match(shut, /1 x 3-input flip-flop/);
  assert.match(shut, /100% fault coverage/);
  assert.equal(scrubNames('Explain sky130_fd_sc_hd__nand2_1_1 and nand2_1', ['sky130_fd_sc_hd__nand2_1', 'nand2_1']), 'Explain [PDK cell]_1 and [PDK cell]');
});
