'use strict';
// Run with:  node engine.test.js
const assert = require('node:assert/strict');
const E = require('./engine.js');
const P = require('./presets.js');
const { Circuit, stepSimulation, propagateFromGate, signalOf } = E;

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`FAIL  ${name}\n${err.stack}`); process.exitCode = 1; }
}
const load = (key) => Circuit.fromJSON(P[key].build());
const steps = (c, n) => { for (let i = 0; i < n; i++) stepSimulation(c); };
function setInput(c, id, v) { c.gates.get(id).state = v; propagateFromGate(c, id, v); }

test('SR latch: set, hold, reset, hold', () => {
  const c = load('sr-latch'); // g1=S g2=R g3=Q g4=Qbar
  steps(c, 4);
  assert.deepEqual([c.gates.get('g3').out, c.gates.get('g4').out], [0, 1], 'starts in reset state');
  setInput(c, 'g1', 1); steps(c, 3);
  assert.deepEqual([c.gates.get('g3').out, c.gates.get('g4').out], [1, 0], 'S=1 sets Q');
  setInput(c, 'g1', 0); steps(c, 5);
  assert.deepEqual([c.gates.get('g3').out, c.gates.get('g4').out], [1, 0], 'Q holds when S released');
  setInput(c, 'g2', 1); steps(c, 3);
  assert.deepEqual([c.gates.get('g3').out, c.gates.get('g4').out], [0, 1], 'R=1 resets Q');
  setInput(c, 'g2', 0); steps(c, 5);
  assert.deepEqual([c.gates.get('g3').out, c.gates.get('g4').out], [0, 1], 'Q stays low when R released');
});

test('oscillators run 100k ticks with no stack overflow', () => {
  const c = load('oscillator');
  const seen = [];
  for (let i = 0; i < 6; i++) { stepSimulation(c); seen.push(c.gates.get('g1').out); }
  assert.deepEqual(seen, [1, 0, 1, 0, 1, 0]);
  steps(c, 100000);
  assert.equal(c.tick, 100006);
});

test('long feedback ring of 5001 gates steps without recursion', () => {
  const c = new Circuit();
  const N = 5001; // odd count of NOTs = ring oscillator
  for (let i = 0; i < N; i++) c.addGate('NOT', 0, 0, { id: `n${i}` });
  for (let i = 0; i < N; i++) c.addWire(`n${i}.out`, `n${(i + 1) % N}.in0`, `r${i}`);
  steps(c, 20);
  assert.equal(c.tick, 20);
});

test('half adder truth table', () => {
  const c = load('half-adder'); // g1=A g2=B g5=SUM g6=CARRY
  for (const [a, b] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    setInput(c, 'g1', a); setInput(c, 'g2', b); steps(c, 3);
    assert.equal(signalOf(c, c.gates.get('g5')), a ^ b, `SUM ${a},${b}`);
    assert.equal(signalOf(c, c.gates.get('g6')), a & b, `CARRY ${a},${b}`);
  }
});

test('clock toggles every `half` ticks', () => {
  const c = new Circuit();
  c.addGate('CLOCK', 0, 0, { id: 'c', half: 2 });
  const seen = [];
  for (let i = 0; i < 8; i++) { stepSimulation(c); seen.push(c.gates.get('c').out); }
  assert.deepEqual(seen, [0, 1, 1, 0, 0, 1, 1, 0]);
});

test('deleting a gate with 3 wires leaves no dangling references', () => {
  const c = load('sr-latch'); // g3 has: R in, Qbar in, out->g4, out->g5  (4 wires) ; use g4 instead
  // g4 (Qbar NOR): S in, Q in, out->g3, out->g6 => 4 wires. Remove one first so it has exactly 3.
  c.removeWire(c.wireInto.get('g6.in0').id);
  const before = c.wires.size;
  const { wires } = c.removeGate('g4');
  assert.equal(wires.length, 3);
  assert.equal(c.wires.size, before - 3);
  assert.equal(c.gates.has('g4'), false);
  assert.deepEqual(c.assertIntegrity(), []);
  for (const w of c.wires.values()) assert.ok(!w.from.startsWith('g4.') && !w.to.startsWith('g4.'));
  assert.equal(c.wireInto.has('g3.in1'), false, 'input that listened to g4 is now unwired');
  steps(c, 5); // still simulates fine
});

test('JSON round trip preserves everything', () => {
  const c = load('half-adder');
  setInput(c, 'g1', 1); steps(c, 3);
  const copy = Circuit.fromJSON(JSON.parse(JSON.stringify(c.toJSON())));
  assert.deepEqual(copy.toJSON(), c.toJSON());
  assert.equal(copy.tick, c.tick);
  assert.deepEqual(copy.assertIntegrity(), []);
});

test('new ids never clash with imported ids', () => {
  const file = { format: 'logic-sim', version: 1, nextId: 1, // lying/old nextId on purpose
    gates: [{ id: 'g40', type: 'AND', x: 2, y: 2 }, { id: 'g7', type: 'LED', x: 9, y: 2 }],
    wires: [{ id: 'w41', from: 'g40.out', to: 'g7.in0' }] };
  const c = Circuit.fromJSON(file);
  assert.equal(c.counter, 41);
  const g = c.addGate('NOT', 20, 2);
  const w = c.addWire(`${g.id}.out`, 'g40.in0');
  assert.equal(g.id, 'g42');
  assert.equal(w.id, 'w43');
  const ids = [...c.gates.keys(), ...c.wires.keys()];
  assert.equal(new Set(ids).size, ids.length);
});

test('import validation rejects malformed files without throwing non-Errors', () => {
  const base = () => ({ format: 'logic-sim', version: 1, gates: [{ id: 'a1', type: 'AND', x: 1, y: 1 }, { id: 'a2', type: 'LED', x: 9, y: 1 }], wires: [] });
  const bad = [
    null, [], 'x', { format: 'nope', version: 1, gates: [], wires: [] },
    { ...base(), version: 99 },
    { ...base(), gates: [{ id: 'a1', type: 'constructor', x: 1, y: 1 }] },
    { ...base(), gates: [{ id: 'a1', type: 'AND', x: 1, y: 1 }, { id: 'a1', type: 'OR', x: 5, y: 5 }] },
    { ...base(), gates: [{ id: 'a.1', type: 'AND', x: 1, y: 1 }] },
    { ...base(), gates: [{ id: 'a1', type: 'AND', x: 'left', y: 1 }] },
    { ...base(), wires: [{ id: 'w1', from: 'a1.out', to: 'nope.in0' }] },
    { ...base(), wires: [{ id: 'w1', from: 'a2.out', to: 'a1.in0' }] },
    { ...base(), wires: [{ id: 'w1', from: 'a1.in0', to: 'a2.in0' }] },
    { ...base(), wires: [{ id: 'w1', from: 'a1.out', to: 'a2.in5' }] },
    { ...base(), wires: [{ id: 'w1', from: 'a1.out', to: 'a2.in0' }, { id: 'w2', from: 'a1.out', to: 'a2.in0' }] },
  ];
  for (const f of bad) assert.throws(() => Circuit.fromJSON(f), Error);
  assert.doesNotThrow(() => Circuit.fromJSON(base()));
});

test('out-of-range positions are clamped onto the grid', () => {
  const c = Circuit.fromJSON({ format: 'logic-sim', version: 1, gates: [{ id: 'a', type: 'AND', x: 999, y: -5 }], wires: [] });
  const g = c.gates.get('a');
  assert.equal(g.x, E.GRID.cols - 4);
  assert.equal(g.y, 0);
});

test('a new wire into a driven input replaces the old wire cleanly', () => {
  const c = new Circuit();
  c.addGate('INPUT', 0, 0, { id: 'a' }); c.addGate('INPUT', 0, 5, { id: 'b' }); c.addGate('NOT', 10, 0, { id: 'n' });
  c.addWire('a.out', 'n.in0'); c.addWire('b.out', 'n.in0');
  assert.equal(c.wires.size, 1);
  assert.deepEqual(c.assertIntegrity(), []);
});

test('every preset loads and passes integrity checks', () => {
  for (const key of Object.keys(P)) {
    const c = load(key);
    assert.deepEqual(c.assertIntegrity(), [], key);
    steps(c, 10);
  }
});

console.log(`\n${passed} tests passed${process.exitCode ? ', some FAILED' : ''}`);
