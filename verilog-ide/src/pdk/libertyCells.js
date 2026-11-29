// The cell list of a licensed (custom) PDK, read from its Liberty file: each cell's pins, its logic function and its
// flip-flop or latch, turned into the same cell entries the SKY130/GF180 manifests hold. `vtmpl` is the cell's behaviour
// in Verilog with {{PIN}} placeholders; the code generator fills in the signals. A cell whose behaviour can't be read
// (no function, tri-state, bus pins, state tables, dont_use) is left out.

// Liberty function -> Verilog expression. Liberty: ! and ' (postfix) are NOT, ^ XOR, & * or a space AND, + | OR.
// `pins` maps each name the expression may use to its Verilog text. Throws on anything else.
export function libertyExpr(fn, pins) {
  const src = String(fn).replace(/\s+/g, ' ').trim();
  const t = src.match(/[A-Za-z_][\w]*|[01]|[!'&*+|^()]/g) || [];
  if (t.join('') !== src.replace(/ /g, '')) throw new Error(`unsupported characters in "${fn}"`);
  let i = 0;
  const startsOperand = x => x === '(' || x === '!' || /^[A-Za-z_01]/.test(x || '');
  const or = () => { let a = and(); while (t[i] === '+' || t[i] === '|') { i++; a = `(${a}|${and()})`; } return a; };
  const and = () => { let a = xor(); while (t[i] === '&' || t[i] === '*' || startsOperand(t[i])) { if (t[i] === '&' || t[i] === '*') i++; a = `(${a}&${xor()})`; } return a; };
  const xor = () => { let a = un(); while (t[i] === '^') { i++; a = `(${a}^${un()})`; } return a; };
  const un = () => { if (t[i] === '!') { i++; return `~${un()}`; } let p = prim(); while (t[i] === "'") { i++; p = `~${p}`; } return p; };
  const prim = () => {
    const x = t[i++];
    if (x === '(') { const e = or(); if (t[i++] !== ')') throw new Error(`unbalanced "${fn}"`); return e; }
    if (x === '0' || x === '1') return `1'b${x}`;
    if (x in pins) return pins[x];
    throw new Error(`unknown name "${x}" in "${fn}"`);
  };
  const e = or();
  if (i !== t.length) throw new Error(`could not read "${fn}"`);
  return e;
}

const bare = s => String(s || '').replace(/[\s()"]/g, '');
const on = v => /^true$/i.test(bare(v));

// "CLK" / "!CLK" / "CLK'" -> { pin, neg } for a clock, clear or preset that is one (possibly inverted) input pin
function edgeOf(expr, ins) {
  const m = bare(expr).match(/^(!?)(\w+)('?)$/);
  return m && ins.includes(m[2]) ? { pin: m[2], neg: !!m[1] !== !!m[3] } : null;
}

const COLORS = { 'combinational/gates': '#4ade80', 'combinational/complex': '#fbbf24', 'combinational/utility': '#94a3b8', 'sequential/flip_flops': '#c084fc', 'sequential/latches': '#f472b6' };

function cellEntry(cell, library) {
  const name = cell.name, kids = cell.children || [];
  if (on(cell.attrs.dont_use) || kids.some(c => ['bus', 'bundle', 'statetable'].includes(c.type))) return null;
  const pins = kids.filter(c => c.type === 'pin');
  const dir = p => bare(p.attrs.direction);
  if (pins.some(p => !['input', 'output', 'internal'].includes(dir(p)))) return null;        // inout: pads, tri-states
  const ins = pins.filter(p => dir(p) === 'input').map(p => p.name), outs = pins.filter(p => dir(p) === 'output');
  if (!outs.length || outs.some(p => p.attrs.three_state)) return null;
  const ph = Object.fromEntries(ins.map(p => [p, `{{${p}}}`]));
  const ff = kids.find(c => c.type === 'ff'), latch = kids.find(c => c.type === 'latch');
  let vtmpl, category, logic;
  if (ff || latch) {
    if (ff && latch) return null;
    const g = ff || latch, [q, qn] = g.name.split(',').map(s => s.replace(/"/g, '').trim());
    // every output must be the stored bit or its inverse
    const pol = outs.map(o => (bare(o.attrs.function) === q ? '' : bare(o.attrs.function) === qn ? '~' : null));
    if (pol.includes(null)) return null;
    const said = v => outs.map((o, k) => `${o.name}<=${pol[k] ? `!(${v})` : v}`).join(', ');
    const set = v => outs.map((o, k) => `{{${o.name}}}<=${pol[k]}${pol[k] ? `(${v})` : v};`).join(' ');
    if (ff) {
      const clk = edgeOf(g.attrs.clocked_on, ins);
      const clr = g.attrs.clear && edgeOf(g.attrs.clear, ins), pre = g.attrs.preset && edgeOf(g.attrs.preset, ins);
      if (!clk || (g.attrs.clear && !clr) || (g.attrs.preset && !pre)) return null;
      const sens = [clk, clr, pre].filter(Boolean).map(e => `${e.neg ? 'negedge' : 'posedge'} {{${e.pin}}}`);
      const cond = e => `${e.neg ? '!' : ''}{{${e.pin}}}`;
      vtmpl = `always @(${sens.join(' or ')})\n        ` +
        (clr ? `if(${cond(clr)}) begin ${set("1'b0")} end\n        else ` : '') +
        (pre ? `if(${cond(pre)}) begin ${set("1'b1")} end\n        else ` : '') +
        `begin ${set(libertyExpr(g.attrs.next_state, ph))} end`;
      category = 'sequential/flip_flops';
      logic = `${clk.neg ? 'negedge' : 'posedge'} ${clk.pin}: ${said(g.attrs.next_state)}${clr ? `; clear: ${g.attrs.clear}` : ''}${pre ? `; preset: ${g.attrs.preset}` : ''}`;
    } else {
      const clr = g.attrs.clear && libertyExpr(g.attrs.clear, ph), pre = g.attrs.preset && libertyExpr(g.attrs.preset, ph);
      vtmpl = `always @(*)\n        ` + (clr ? `if(${clr}) begin ${set("1'b0")} end\n        else ` : '') + (pre ? `if(${pre}) begin ${set("1'b1")} end\n        else ` : '') +
        `if(${libertyExpr(g.attrs.enable, ph)}) begin ${set(libertyExpr(g.attrs.data_in, ph))} end`;
      category = 'sequential/latches';
      logic = `while ${g.attrs.enable}: ${said(g.attrs.data_in)}`;
    }
  } else {
    if (outs.some(o => !o.attrs.function)) return null;
    vtmpl = outs.map(o => `assign {{${o.name}}}=${libertyExpr(o.attrs.function, ph)};`).join('\n    ');
    logic = outs.map(o => `${o.name} = ${o.attrs.function}`).join(', ');
    category = outs.length > 1 ? 'combinational/complex' : ins.length <= 1 ? 'combinational/utility' : 'combinational/gates';
  }
  const label = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return {
    id: name, cell: name, label, abstract: label.toUpperCase(), symbol: label.slice(0, 6).toUpperCase(), category, color: COLORS[category],
    ports: { inputs: ins.map(n => ({ name: n, width: 1 })), outputs: outs.map(o => ({ name: o.name, width: 1 })) },
    vtmpl, licensed: true,
    logic,
    description: `${name} from ${library} (licensed PDK).`,
    area: parseFloat(cell.attrs.area) || null,
  };
}

// Liberty tree (libertyParser.parseLibertyTree) -> a cells manifest like pdk/<id>/cells-manifest.json
export function manifestFromLiberty(tree, pdkId) {
  const lib = (tree.children || []).find(c => c.type === 'library') || tree;
  const cells = [];
  for (const c of (lib.children || []).filter(c => c.type === 'cell')) {
    try { const e = cellEntry(c, lib.name); if (e) cells.push(e); } catch { /* unreadable function: left out */ }
  }
  return { pdkId, library: lib.name, description: `${lib.name} — ${cells.length} cells (licensed PDK)`, powerPorts: [], powerNets: {}, cells };
}
