'use strict';

/*
 * LogicLab engine: pure logic, no DOM.
 *
 * Graph model
 *   gate : { id, type, x, y, out, state, half, label }
 *   wire : { id, from: "<gateId>.out", to: "<gateId>.in<N>", value }
 *   Circuit keeps two indexes so the simulator never scans the wire list:
 *     wireInto  : Map<inputPinId, wire>      (an input pin has at most one wire)
 *     wiresFrom : Map<outputPinId, wire[]>   (an output pin can fan out)
 *
 * Simulation model
 *   Double-buffered ticks. stepSimulation() READS only committed wire values
 *   (the previous tick) and WRITES only after every gate has been evaluated.
 *   There is no recursion anywhere, so feedback loops cannot overflow the stack.
 */
const LogicEngine = (() => {
  const GRID = Object.freeze({ cols: 40, rows: 26 });
  const FORMAT = 'logic-sim';
  const VERSION = 1;
  const HALF_PERIODS = Object.freeze([1, 2, 4, 8, 16]);
  const LIMITS = Object.freeze({ gates: 1000, wires: 4000, label: 12 });
  const ID_RE = /^[A-Za-z0-9_-]+$/;

  const twoInput = (label) => Object.freeze({ label, w: 4, h: 4, inputs: 2, hasOutput: true });
  const TYPES = Object.freeze({
    AND: twoInput('AND'),
    OR: twoInput('OR'),
    XOR: twoInput('XOR'),
    NAND: twoInput('NAND'),
    NOR: twoInput('NOR'),
    NOT: Object.freeze({ label: 'NOT', w: 3, h: 2, inputs: 1, hasOutput: true }),
    INPUT: Object.freeze({ label: 'INPUT', w: 3, h: 2, inputs: 0, hasOutput: true }),
    CLOCK: Object.freeze({ label: 'CLOCK', w: 3, h: 2, inputs: 0, hasOutput: true }),
    LED: Object.freeze({ label: 'LED', w: 3, h: 2, inputs: 1, hasOutput: false }),
  });
  const isType = (t) => typeof t === 'string' && Object.prototype.hasOwnProperty.call(TYPES, t);

  /* ---------- pins ---------- */

  const inPin = (gateId, i) => `${gateId}.in${i}`;
  const outPin = (gateId) => `${gateId}.out`;

  function parsePin(pinId) {
    if (typeof pinId !== 'string') return null;
    const m = /^([A-Za-z0-9_-]+)\.(out|in(\d+))$/.exec(pinId);
    if (!m) return null;
    return { gateId: m[1], kind: m[2] === 'out' ? 'out' : 'in', index: m[3] === undefined ? 0 : Number(m[3]) };
  }

  /** Pin offsets in grid cells, relative to the component's top-left corner. */
  function pinLayout(type) {
    const d = TYPES[type];
    let inputs = [];
    if (d.inputs === 2) inputs = [{ dx: 0, dy: 1 }, { dx: 0, dy: 3 }];
    else if (d.inputs === 1) inputs = [{ dx: 0, dy: 1 }];
    const output = d.hasOutput ? { dx: d.w, dy: d.h === 4 ? 2 : 1 } : null;
    return { inputs, output };
  }

  /* ---------- evaluation ---------- */

  function evaluateGate(gate, inputs, tick) {
    const a = inputs[0] ?? 0;
    const b = inputs[1] ?? 0;
    switch (gate.type) {
      case 'AND': return a & b;
      case 'OR': return a | b;
      case 'XOR': return a ^ b;
      case 'NAND': return (a & b) ^ 1;
      case 'NOR': return (a | b) ^ 1;
      case 'NOT': return a ^ 1;
      case 'LED': return a;
      case 'INPUT': return gate.state;
      case 'CLOCK': return Math.floor(tick / gate.half) % 2;
      default: return 0;
    }
  }

  /** Commit one gate's new output value to the gate and to every wire leaving it. */
  function propagateFromGate(circuit, gateId, value) {
    const gate = circuit.gates.get(gateId);
    if (!gate) return;
    gate.out = value;
    const wires = circuit.wiresFrom.get(outPin(gateId));
    if (wires) for (const wire of wires) wire.value = value;
  }

  /**
   * One discrete tick, double buffered.
   *   Phase 1 (read):  every gate reads input wires as they were at the END of the previous tick.
   *   Phase 2 (write): only after all gates are evaluated are the new values committed to the wires.
   * Cost is O(gates + wires) per tick with no recursion.
   */
  function stepSimulation(circuit) {
    const nextTick = circuit.tick + 1;
    const nextStates = new Map();
    for (const gate of circuit.gates.values()) {
      const n = TYPES[gate.type].inputs;
      const inputs = new Array(n);
      for (let i = 0; i < n; i++) inputs[i] = circuit.wireInto.get(inPin(gate.id, i))?.value ?? 0;
      nextStates.set(gate.id, evaluateGate(gate, inputs, nextTick));
    }
    for (const [gateId, outputVal] of nextStates) propagateFromGate(circuit, gateId, outputVal);
    circuit.tick = nextTick;
  }

  /** What a component currently "shows": LEDs are pure sinks and mirror their wire. */
  function signalOf(circuit, gate) {
    if (gate.type === 'LED') return circuit.wireInto.get(inPin(gate.id, 0))?.value ?? 0;
    return gate.out;
  }

  /* ---------- circuit ---------- */

  const clampInt = (v, min, max) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('Component positions must be numbers');
    return Math.min(max, Math.max(min, Math.round(v)));
  };

  class Circuit {
    constructor() {
      this.gates = new Map();
      this.wires = new Map();
      this.wireInto = new Map();
      this.wiresFrom = new Map();
      this.tick = 0;
      this.counter = 0; // highest numeric id suffix handed out or seen so far
    }

    /** Fresh id; loops until it is unused so it can never clash with an existing one. */
    nextId(prefix) {
      let id;
      do { id = `${prefix}${++this.counter}`; } while (this.gates.has(id) || this.wires.has(id));
      return id;
    }

    _bump(id) {
      const m = /(\d+)$/.exec(id);
      if (!m) return;
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > this.counter) this.counter = n;
    }

    suggestLabel(type) {
      const used = new Set([...this.gates.values()].map((g) => g.label));
      if (type === 'INPUT') {
        for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') if (!used.has(ch)) return ch;
        return '';
      }
      if (type === 'LED') { for (let i = 1; ; i++) if (!used.has(`L${i}`)) return `L${i}`; }
      if (type === 'CLOCK') { for (let i = 1; ; i++) { const l = i === 1 ? 'CLK' : `CLK${i}`; if (!used.has(l)) return l; } }
      return '';
    }

    addGate(type, x, y, props = {}) {
      if (!isType(type)) throw new Error(`Unknown component type "${type}"`);
      const id = props.id ?? this.nextId('g');
      if (this.gates.has(id) || this.wires.has(id)) throw new Error(`Duplicate id "${id}"`);
      const gate = {
        id, type, x, y,
        out: props.out ? 1 : 0,
        state: props.state ? 1 : 0,
        half: HALF_PERIODS.includes(props.half) ? props.half : 2,
        label: typeof props.label === 'string' ? props.label.slice(0, LIMITS.label) : '',
      };
      if (type === 'INPUT') gate.out = gate.state;
      this.gates.set(id, gate);
      this._bump(id);
      return gate;
    }

    _indexAdd(wire) {
      this.wireInto.set(wire.to, wire);
      let list = this.wiresFrom.get(wire.from);
      if (!list) { list = []; this.wiresFrom.set(wire.from, list); }
      list.push(wire);
    }

    _indexRemove(wire) {
      if (this.wireInto.get(wire.to) === wire) this.wireInto.delete(wire.to);
      const list = this.wiresFrom.get(wire.from);
      if (list) {
        const i = list.indexOf(wire);
        if (i >= 0) list.splice(i, 1);
        if (list.length === 0) this.wiresFrom.delete(wire.from);
      }
    }

    /** Connect an output pin to an input pin. An input pin has one driver: a new wire replaces the old one. */
    addWire(from, to, id) {
      const a = parsePin(from);
      const b = parsePin(to);
      if (!a || !b || a.kind !== 'out' || b.kind !== 'in') throw new Error('A wire must run from an output pin to an input pin');
      const ga = this.gates.get(a.gateId);
      const gb = this.gates.get(b.gateId);
      if (!ga || !gb) throw new Error('Wire refers to a component that does not exist');
      if (!TYPES[ga.type].hasOutput) throw new Error(`${ga.type} has no output pin`);
      if (b.index >= TYPES[gb.type].inputs) throw new Error(`${gb.type} has no input pin ${b.index}`);
      const wid = id ?? this.nextId('w');
      if (this.wires.has(wid) || this.gates.has(wid)) throw new Error(`Duplicate id "${wid}"`);
      const existing = this.wireInto.get(to);
      if (existing) this.removeWire(existing.id);
      const wire = { id: wid, from, to, value: ga.out };
      this.wires.set(wid, wire);
      this._indexAdd(wire);
      this._bump(wid);
      return wire;
    }

    removeWire(id) {
      const wire = this.wires.get(id);
      if (!wire) return false;
      this.wires.delete(id);
      this._indexRemove(wire);
      return true;
    }

    /** Remove a component AND every wire attached to it. Returns what was removed. */
    removeGate(id) {
      const gate = this.gates.get(id);
      if (!gate) return { gate: null, wires: [] };
      const doomed = new Set();
      const def = TYPES[gate.type];
      for (let i = 0; i < def.inputs; i++) {
        const w = this.wireInto.get(inPin(id, i));
        if (w) doomed.add(w);
      }
      for (const w of this.wiresFrom.get(outPin(id)) ?? []) doomed.add(w);
      const removed = [];
      for (const w of doomed) { this.removeWire(w.id); removed.push(w.id); }
      this.gates.delete(id);
      return { gate, wires: removed };
    }

    /** Make every wire show the value of the output pin that drives it. */
    syncWires() {
      for (const w of this.wires.values()) w.value = this.gates.get(parsePin(w.from).gateId)?.out ?? 0;
    }

    reset() {
      this.tick = 0;
      for (const g of this.gates.values()) g.out = g.type === 'INPUT' ? g.state : 0;
      this.syncWires();
    }

    rebuildIndex() {
      this.wireInto.clear();
      this.wiresFrom.clear();
      for (const w of this.wires.values()) this._indexAdd(w);
    }

    /** Returns a list of problems; empty means the graph has no dangling references. */
    assertIntegrity() {
      const problems = [];
      for (const w of this.wires.values()) {
        const a = parsePin(w.from);
        const b = parsePin(w.to);
        if (!a || !this.gates.has(a.gateId)) problems.push(`wire ${w.id}: missing source ${w.from}`);
        if (!b || !this.gates.has(b.gateId)) problems.push(`wire ${w.id}: missing target ${w.to}`);
        if (this.wireInto.get(w.to) !== w) problems.push(`wire ${w.id}: not in wireInto`);
        if (!(this.wiresFrom.get(w.from) ?? []).includes(w)) problems.push(`wire ${w.id}: not in wiresFrom`);
      }
      for (const [pin, w] of this.wireInto) if (this.wires.get(w.id) !== w || w.to !== pin) problems.push(`wireInto[${pin}] is stale`);
      for (const [pin, list] of this.wiresFrom) {
        for (const w of list) if (this.wires.get(w.id) !== w || w.from !== pin) problems.push(`wiresFrom[${pin}] is stale`);
      }
      return problems;
    }

    toJSON() {
      return {
        format: FORMAT,
        version: VERSION,
        grid: { cols: GRID.cols, rows: GRID.rows },
        tick: this.tick,
        nextId: this.counter + 1,
        gates: [...this.gates.values()].map((g) => {
          const o = { id: g.id, type: g.type, x: g.x, y: g.y, label: g.label, out: g.out };
          if (g.type === 'INPUT') o.state = g.state;
          if (g.type === 'CLOCK') o.half = g.half;
          return o;
        }),
        wires: [...this.wires.values()].map((w) => ({ id: w.id, from: w.from, to: w.to })),
      };
    }

    /** Validate and build a circuit; throws Error with a readable message and never half-builds. */
    static fromJSON(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Circuit file must be a JSON object');
      if (data.format !== FORMAT) throw new Error(`Not a LogicLab circuit (expected format "${FORMAT}")`);
      if (!Number.isInteger(data.version) || data.version < 1 || data.version > VERSION) throw new Error('Unsupported circuit file version');
      if (!Array.isArray(data.gates) || !Array.isArray(data.wires)) throw new Error('Circuit file needs "gates" and "wires" arrays');
      if (data.gates.length > LIMITS.gates || data.wires.length > LIMITS.wires) throw new Error('Circuit is too large');

      const c = new Circuit();
      for (const raw of data.gates) {
        if (!raw || typeof raw !== 'object') throw new Error('Every component must be an object');
        if (!isType(raw.type)) throw new Error(`Unknown component type "${raw.type}"`);
        if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) throw new Error(`Bad component id "${raw.id}"`);
        const def = TYPES[raw.type];
        c.addGate(raw.type, clampInt(raw.x, 0, GRID.cols - def.w), clampInt(raw.y, 0, GRID.rows - def.h), {
          id: raw.id, label: raw.label, state: raw.state, half: raw.half, out: raw.out,
        });
      }
      for (const raw of data.wires) {
        if (!raw || typeof raw !== 'object') throw new Error('Every wire must be an object');
        if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) throw new Error(`Bad wire id "${raw.id}"`);
        if (c.wireInto.has(raw.to)) throw new Error(`Input pin ${raw.to} is driven by more than one wire`);
        c.addWire(raw.from, raw.to, raw.id);
      }
      // Never hand out an id at or below anything already in the file.
      if (Number.isInteger(data.nextId) && data.nextId > 0) c.counter = Math.max(c.counter, data.nextId - 1);
      c.tick = Number.isInteger(data.tick) && data.tick >= 0 ? data.tick : 0;
      c.syncWires();
      return c;
    }
  }

  return {
    GRID, TYPES, HALF_PERIODS, FORMAT, VERSION, Circuit,
    evaluateGate, propagateFromGate, stepSimulation, signalOf,
    pinLayout, inPin, outPin, parsePin,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = LogicEngine;
