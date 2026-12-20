'use strict';

/* LogicLab UI: SVG workspace, pointer interaction, run loop, persistence. The simulation itself lives in engine.js. */
(() => {
  const {
    Circuit, stepSimulation, propagateFromGate, signalOf,
    pinLayout, inPin, outPin, parsePin, GRID, TYPES, HALF_PERIODS,
  } = LogicEngine;

  const C = 24; // pixels per grid cell
  const BOARD_W = GRID.cols * C;
  const BOARD_H = GRID.rows * C;
  const NS = 'http://www.w3.org/2000/svg';
  const STORAGE_KEY = 'logiclab.circuit.v1';
  const HIST_LEN = 64;
  const MAX_UNDO = 100;
  const LABELLED = new Set(['INPUT', 'LED', 'CLOCK']);
  const PROBE_ORDER = { INPUT: 0, CLOCK: 1, LED: 2 };

  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const snap = (v) => Math.round(v / C) * C;

  const state = {
    circuit: new Circuit(),
    running: false,
    speed: 4,
    selectedId: null,
    pending: null,   // { pin, kind } while a wire is being drawn
    armedType: null, // palette tool waiting for a click on the board
    pointer: null,   // last pointer position over the board, in board pixels
    history: new Map(), // gateId -> last HIST_LEN samples (timing diagram)
    undo: [],
    redo: [],
  };

  const svg = $('board');
  const gateEls = new Map();
  const wireEls = new Map();
  let gWires, gGates, gOverlay, ghost = null, tempWire = null;

  /* ====================================================================
   * DOM helpers
   * ================================================================== */

  function svgEl(tag, attrs, parent) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  }

  function svgText(parent, x, y, str, cls, anchor) {
    const t = svgEl('text', { x, y, class: cls }, parent);
    if (anchor) t.setAttribute('text-anchor', anchor);
    t.textContent = str;
    return t;
  }

  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') n.className = v;
      else n.setAttribute(k, v);
    }
    for (const kid of kids) n.append(kid);
    return n;
  }

  let toastTimer = 0;
  function toast(msg, kind = 'info') {
    const t = $('toast');
    t.textContent = msg;
    t.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast'; }, 3400);
  }

  /* ====================================================================
   * Board setup (fixed grid)
   * ================================================================== */

  function buildBoard() {
    svg.setAttribute('width', BOARD_W);
    svg.setAttribute('height', BOARD_H);
    svg.setAttribute('viewBox', `0 0 ${BOARD_W} ${BOARD_H}`);
    const defs = svgEl('defs', {}, svg);
    const minor = svgEl('pattern', { id: 'grid-minor', width: C, height: C, patternUnits: 'userSpaceOnUse' }, defs);
    svgEl('path', { d: `M ${C} 0 L 0 0 0 ${C}`, class: 'grid-minor' }, minor);
    const major = svgEl('pattern', { id: 'grid-major', width: C * 5, height: C * 5, patternUnits: 'userSpaceOnUse' }, defs);
    svgEl('path', { d: `M ${C * 5} 0 L 0 0 0 ${C * 5}`, class: 'grid-major' }, major);
    svgEl('rect', { width: BOARD_W, height: BOARD_H, fill: 'url(#grid-minor)' }, svg);
    svgEl('rect', { width: BOARD_W, height: BOARD_H, fill: 'url(#grid-major)', 'pointer-events': 'none' }, svg);
    gWires = svgEl('g', { id: 'layer-wires' }, svg);
    gGates = svgEl('g', { id: 'layer-gates' }, svg);
    gOverlay = svgEl('g', { id: 'layer-overlay' }, svg);
  }

  function boardPoint(e) {
    const r = svg.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /* ====================================================================
   * Geometry
   * ================================================================== */

  function pinPoint(pinId) {
    const p = parsePin(pinId);
    const gate = state.circuit.gates.get(p.gateId);
    const lay = pinLayout(gate.type);
    const d = p.kind === 'out' ? lay.output : lay.inputs[p.index];
    return { x: (gate.x + d.dx) * C, y: (gate.y + d.dy) * C };
  }

  /** Orthogonal route. Forward wires use a vertical lane per source gate so different sources do not overlap. */
  function routeWire(wire) {
    const a = pinPoint(wire.from);
    const b = pinPoint(wire.to);
    const src = parsePin(wire.from);
    const dst = parsePin(wire.to);
    if (b.x >= a.x + 2 * C) {
      const lane = (((parseInt(src.gateId.replace(/\D/g, ''), 10) || 0) % 3) - 1) * C;
      const mid = clamp(snap((a.x + b.x) / 2) + lane, a.x + C, b.x - C);
      return [a, { x: mid, y: a.y }, { x: mid, y: b.y }, b];
    }
    // Feedback / backwards wire: leave right, travel in a channel between rows, re-enter from the left.
    const ax = Math.min(a.x + C, BOARD_W - 6);
    const bx = Math.max(b.x - C * (1 + dst.index), 6);
    let ym;
    if (Math.abs(a.y - b.y) < 2 * C) {
      ym = Math.max(a.y, b.y) + 3 * C;
    } else {
      const m = (a.y + b.y) / 2 / C;
      ym = (a.y < b.y ? Math.floor(m) : Math.ceil(m)) * C;
    }
    ym = Math.min(ym, BOARD_H - C);
    return [a, { x: ax, y: a.y }, { x: ax, y: ym }, { x: bx, y: ym }, { x: bx, y: b.y }, b];
  }

  function toPath(pts) {
    const clean = pts.filter((p, i) => i === 0 || p.x !== pts[i - 1].x || p.y !== pts[i - 1].y);
    return clean.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' ');
  }

  function isFree(type, x, y, ignoreId) {
    const d = TYPES[type];
    for (const o of state.circuit.gates.values()) {
      if (o.id === ignoreId) continue;
      const od = TYPES[o.type];
      // one empty column is required between components so pins and wires have room
      if (x < o.x + od.w + 1 && o.x < x + d.w + 1 && y < o.y + od.h && o.y < y + d.h) return false;
    }
    return true;
  }

  function placementFor(type, pos) {
    const d = TYPES[type];
    return {
      x: clamp(Math.round(pos.x / C - d.w / 2), 0, GRID.cols - d.w),
      y: clamp(Math.round(pos.y / C - d.h / 2), 0, GRID.rows - d.h),
    };
  }

  /* ====================================================================
   * Rendering
   * ================================================================== */

  function render() {
    gWires.replaceChildren();
    gGates.replaceChildren();
    gateEls.clear();
    wireEls.clear();
    ghost = null;
    tempWire = null;
    gOverlay.replaceChildren();
    for (const wire of state.circuit.wires.values()) renderWire(wire);
    for (const gate of state.circuit.gates.values()) renderGate(gate);
    updateWireGeometry();
    updateSignals();
    updateInspector();
    updateModeClasses();
    updateStatus();
    updateUndoButtons();
    drawTiming();
  }

  function renderWire(wire) {
    const g = svgEl('g', { class: 'wire', 'data-wire': wire.id }, gWires);
    const hit = svgEl('path', { class: 'wire-hit' }, g);
    const line = svgEl('path', { class: 'wire-line' }, g);
    svgEl('title', {}, g).textContent = 'Click to delete this wire';
    wireEls.set(wire.id, { g, hit, line });
  }

  function updateWireGeometry() {
    for (const wire of state.circuit.wires.values()) {
      const e = wireEls.get(wire.id);
      if (!e) continue;
      const d = toPath(routeWire(wire));
      e.hit.setAttribute('d', d);
      e.line.setAttribute('d', d);
    }
  }

  function makePin(parent, pinId, kind, x, y) {
    const g = svgEl('g', { class: 'pin-g', 'data-pin': pinId, 'data-kind': kind }, parent);
    svgEl('circle', { class: 'pin-hit', cx: x, cy: y, r: 11 }, g);
    const dot = svgEl('circle', { class: 'pin', cx: x, cy: y, r: 5 }, g);
    return { g, dot };
  }

  function renderGate(gate) {
    const def = TYPES[gate.type];
    const w = def.w * C;
    const h2 = def.h * C;
    const g = svgEl('g', {
      class: `gate type-${gate.type.toLowerCase()}`,
      'data-gate': gate.id,
      transform: `translate(${gate.x * C} ${gate.y * C})`,
    }, gGates);
    svgEl('rect', { class: 'gate-body', width: w, height: h2, rx: 8 }, g);
    const refs = { g, inPins: [], outPin: null, valueText: null, knob: null };

    if (gate.type === 'INPUT') {
      svgText(g, 8, 14, gate.label, 'gate-label', 'start');
      svgEl('rect', { class: 'switch-track', x: 10, y: 24, width: 34, height: 16, rx: 8 }, g);
      refs.knob = svgEl('circle', { class: 'switch-knob', cx: 18, cy: 32, r: 6 }, g);
      refs.valueText = svgText(g, 58, 37, '0', 'gate-value');
    } else if (gate.type === 'CLOCK') {
      svgText(g, 8, 14, gate.label, 'gate-label', 'start');
      svgText(g, w - 6, 14, `T/2=${gate.half}`, 'gate-label', 'end');
      svgEl('path', { class: 'clock-icon', d: 'M10 38 h6 v-12 h8 v12 h8 v-12 h6' }, g);
      refs.valueText = svgText(g, 58, 40, '0', 'gate-value');
    } else if (gate.type === 'LED') {
      svgText(g, w / 2, 12, gate.label, 'gate-label', 'middle');
      svgEl('circle', { class: 'lamp', cx: w / 2, cy: 30, r: 12 }, g);
      refs.valueText = svgText(g, w / 2, 36, '0', 'gate-value');
    } else {
      svgText(g, w / 2, h2 / 2, def.label, 'gate-text');
    }

    const lay = pinLayout(gate.type);
    lay.inputs.forEach((d, i) => refs.inPins.push(makePin(g, inPin(gate.id, i), 'in', d.dx * C, d.dy * C)));
    if (lay.output) refs.outPin = makePin(g, outPin(gate.id), 'out', lay.output.dx * C, lay.output.dy * C);
    g.classList.toggle('selected', gate.id === state.selectedId);
    gateEls.set(gate.id, refs);
  }

  /** Cheap per-tick refresh: only toggles classes/text, never rebuilds the DOM. */
  function updateSignals() {
    const c = state.circuit;
    for (const wire of c.wires.values()) {
      wireEls.get(wire.id)?.line.classList.toggle('hi', wire.value === 1);
    }
    for (const gate of c.gates.values()) {
      const e = gateEls.get(gate.id);
      if (!e) continue;
      const sig = signalOf(c, gate);
      e.g.classList.toggle('hi', sig === 1);
      e.outPin?.dot.classList.toggle('hi', gate.out === 1);
      e.inPins.forEach((p, i) => {
        const wire = c.wireInto.get(inPin(gate.id, i));
        p.dot.classList.toggle('hi', !!wire && wire.value === 1);
      });
      if (e.valueText) e.valueText.textContent = String(sig);
      if (e.knob) e.knob.setAttribute('cx', sig ? 38 : 18);
    }
    $('tick-count').textContent = c.tick;
  }

  function updateModeClasses() {
    svg.classList.toggle('armed', !!state.armedType);
    svg.classList.toggle('wiring', !!state.pending);
    svg.classList.toggle('pending-out', state.pending?.kind === 'out');
    svg.classList.toggle('pending-in', state.pending?.kind === 'in');
    for (const [id, e] of gateEls) {
      for (const pin of [...e.inPins, e.outPin]) {
        if (pin) pin.g.classList.toggle('origin', pin.g.dataset.pin === state.pending?.pin);
      }
      void id;
    }
    document.querySelectorAll('#palette .pal').forEach((b) => b.classList.toggle('active', b.dataset.type === state.armedType));
    setHint();
  }

  function setHint() {
    let msg = 'Wire an output pin to an input pin. Click a wire to delete it. Space = play/pause, N = step, Del = delete selected.';
    if (state.pending) msg = `Now click ${state.pending.kind === 'out' ? 'an input' : 'an output'} pin to finish the wire. Esc cancels.`;
    else if (state.armedType) msg = `Click the board to place ${TYPES[state.armedType].label}. Shift keeps the tool armed. Esc cancels.`;
    $('hint').textContent = msg;
  }

  function updateStatus() {
    const c = state.circuit;
    $('stat-counts').textContent = `${c.gates.size} components / ${c.wires.size} wires`;
  }

  /* ====================================================================
   * Selection + inspector
   * ================================================================== */

  function select(id) {
    state.selectedId = id;
    for (const [gid, e] of gateEls) e.g.classList.toggle('selected', gid === id);
    updateInspector();
  }

  function wireCount(gate) {
    const c = state.circuit;
    let n = c.wiresFrom.get(outPin(gate.id))?.length ?? 0;
    for (let i = 0; i < TYPES[gate.type].inputs; i++) if (c.wireInto.has(inPin(gate.id, i))) n++;
    return n;
  }

  function updateInspector() {
    const box = $('inspector-body');
    box.replaceChildren();
    const gate = state.selectedId ? state.circuit.gates.get(state.selectedId) : null;
    if (!gate) {
      box.append(h('p', { class: 'note' }, 'Select a component to rename it or change its settings. Click a Toggle to flip it.'));
      return;
    }
    box.append(
      h('div', { class: 'row' }, 'Type', h('b', {}, gate.type)),
      h('div', { class: 'row' }, 'ID', h('b', {}, gate.id)),
      h('div', { class: 'row' }, 'Wires attached', h('b', {}, String(wireCount(gate)))),
    );
    if (LABELLED.has(gate.type)) {
      box.append(h('label', { for: 'insp-label' }, 'Label'));
      const input = h('input', { type: 'text', id: 'insp-label', maxlength: '12' });
      input.value = gate.label;
      input.addEventListener('change', () => {
        pushUndo();
        gate.label = input.value.trim().slice(0, 12);
        afterChange();
      });
      box.append(input);
    }
    if (gate.type === 'CLOCK') {
      box.append(h('label', { for: 'insp-half' }, 'Half-period (ticks per level)'));
      const sel = h('select', { id: 'insp-half' });
      for (const n of HALF_PERIODS) {
        const o = h('option', { value: String(n) }, String(n));
        if (n === gate.half) o.selected = true;
        sel.append(o);
      }
      sel.addEventListener('change', () => {
        pushUndo();
        gate.half = Number(sel.value);
        afterChange();
      });
      box.append(sel);
    }
    const del = h('button', { class: 'btn danger', type: 'button' }, 'Delete component');
    del.addEventListener('click', () => deleteGate(gate.id));
    box.append(del);
  }

  /* ====================================================================
   * Undo / redo (snapshots of the circuit JSON)
   * ================================================================== */

  const snapshot = () => JSON.stringify(state.circuit.toJSON());

  function pushUndo() {
    state.undo.push(snapshot());
    if (state.undo.length > MAX_UNDO) state.undo.shift();
    state.redo.length = 0;
  }

  function restore(json) {
    const next = Circuit.fromJSON(JSON.parse(json));
    const cur = state.circuit;
    // Undo rewinds the layout, not the running simulation: keep live signal values for surviving components.
    for (const g of next.gates.values()) {
      const old = cur.gates.get(g.id);
      if (old && old.type === g.type) {
        g.out = old.out;
        if (g.type === 'INPUT') g.state = old.state;
      }
    }
    next.counter = Math.max(next.counter, cur.counter); // ids are never reused
    next.tick = cur.tick;
    next.syncWires();
    state.circuit = next;
    if (state.selectedId && !next.gates.has(state.selectedId)) state.selectedId = null;
    cancelPending();
    pruneHistory();
    afterChange();
  }

  function undo() {
    if (!state.undo.length) return;
    const prev = state.undo.pop();
    state.redo.push(snapshot());
    restore(prev);
  }

  function redo() {
    if (!state.redo.length) return;
    const next = state.redo.pop();
    state.undo.push(snapshot());
    restore(next);
  }

  function updateUndoButtons() {
    $('btn-undo').disabled = state.undo.length === 0;
    $('btn-redo').disabled = state.redo.length === 0;
  }

  /* ====================================================================
   * Editing actions
   * ================================================================== */

  function afterChange() {
    render();
    scheduleSave();
  }

  function addGateAt(type, x, y) {
    const gate = state.circuit.addGate(type, x, y, { label: state.circuit.suggestLabel(type) });
    return gate;
  }

  function deleteGate(id) {
    const c = state.circuit;
    const gate = c.gates.get(id);
    if (!gate) return;
    pushUndo();
    const { wires } = c.removeGate(id);        // removes the gate AND every attached wire + index entries
    if (state.selectedId === id) state.selectedId = null;
    if (state.pending && parsePin(state.pending.pin).gateId === id) state.pending = null;
    state.history.delete(id);
    afterChange();
    toast(`Deleted ${gate.type}${gate.label ? ` "${gate.label}"` : ''} and ${wires.length} attached wire${wires.length === 1 ? '' : 's'}`);
  }

  function deleteWire(id) {
    if (!state.circuit.wires.has(id)) return;
    pushUndo();
    state.circuit.removeWire(id);
    afterChange();
  }

  function connect(from, to) {
    try {
      const replacing = state.circuit.wireInto.has(to);
      pushUndo();
      state.circuit.addWire(from, to);
      afterChange();
      if (replacing) toast('That input already had a wire, so the old one was replaced');
    } catch (err) {
      state.undo.pop();
      toast(err.message, 'error');
    }
  }

  function toggleInput(id) {
    const gate = state.circuit.gates.get(id);
    if (!gate || gate.type !== 'INPUT') return;
    gate.state ^= 1;
    propagateFromGate(state.circuit, id, gate.state); // a source: its wires follow immediately
    updateSignals();
    scheduleSave();
  }

  /* ====================================================================
   * Wiring
   * ================================================================== */

  function handlePinClick(pinId, kind) {
    const p = state.pending;
    if (!p) {
      state.pending = { pin: pinId, kind };
      select(null);
      updateModeClasses();
      updateTempWire();
      return;
    }
    if (p.pin === pinId) { cancelPending(); return; }
    if (p.kind === kind) { // same kind clicked: just restart from this pin
      state.pending = { pin: pinId, kind };
      updateModeClasses();
      updateTempWire();
      return;
    }
    const from = p.kind === 'out' ? p.pin : pinId;
    const to = p.kind === 'in' ? p.pin : pinId;
    cancelPending();
    connect(from, to);
  }

  function cancelPending() {
    state.pending = null;
    tempWire?.remove();
    tempWire = null;
    updateModeClasses();
  }

  function updateTempWire() {
    if (!state.pending || !state.circuit.gates.has(parsePin(state.pending.pin).gateId)) { tempWire?.remove(); tempWire = null; return; }
    if (!tempWire) tempWire = svgEl('path', { class: 'temp-wire' }, gOverlay);
    const a = pinPoint(state.pending.pin);
    const b = state.pointer || a;
    tempWire.setAttribute('d', `M${a.x} ${a.y} L${b.x} ${b.y}`);
  }

  /* ====================================================================
   * Placing components (click-to-place or drag from the palette)
   * ================================================================== */

  function armTool(type) {
    cancelPending();
    state.armedType = type;
    updateModeClasses();
  }

  function disarmTool() {
    state.armedType = null;
    ghost?.remove();
    ghost = null;
    updateModeClasses();
  }

  function showGhost(pos) {
    if (!state.armedType || !pos) { ghost?.remove(); ghost = null; return; }
    const d = TYPES[state.armedType];
    const { x, y } = placementFor(state.armedType, pos);
    if (!ghost) ghost = svgEl('rect', { class: 'ghost', rx: 8 }, gOverlay);
    ghost.setAttribute('x', x * C);
    ghost.setAttribute('y', y * C);
    ghost.setAttribute('width', d.w * C);
    ghost.setAttribute('height', d.h * C);
    ghost.classList.toggle('bad', !isFree(state.armedType, x, y, null));
  }

  function placeArmedAt(pos, keepArmed) {
    const type = state.armedType;
    if (!type) return;
    const { x, y } = placementFor(type, pos);
    if (!isFree(type, x, y, null)) { toast('That spot overlaps another component. Leave one empty column between them.', 'error'); return; }
    pushUndo();
    const gate = addGateAt(type, x, y);
    if (!keepArmed) disarmTool();
    state.selectedId = gate.id;
    afterChange();
  }

  let paletteDrag = null;

  function wirePalette() {
    document.querySelectorAll('#palette .pal').forEach((btn) => {
      const type = btn.dataset.type;
      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        paletteDrag = { type, sx: e.clientX, sy: e.clientY, moved: false, wasArmed: state.armedType === type };
        armTool(type);
      });
      btn.addEventListener('click', (e) => { if (e.detail === 0) armTool(type); }); // keyboard activation
    });

    window.addEventListener('pointermove', (e) => {
      if (!paletteDrag) return;
      if (Math.hypot(e.clientX - paletteDrag.sx, e.clientY - paletteDrag.sy) > 6) paletteDrag.moved = true;
      if (!paletteDrag.moved) return;
      const r = svg.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      showGhost(inside ? boardPoint(e) : null);
    });

    window.addEventListener('pointerup', (e) => {
      if (!paletteDrag) return;
      const d = paletteDrag;
      paletteDrag = null;
      if (d.moved) {
        const r = svg.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (inside) placeArmedAt(boardPoint(e), e.shiftKey); else disarmTool();
      } else if (d.wasArmed) {
        disarmTool(); // second click on an armed button turns it off
      }
    });
  }

  /* ====================================================================
   * Dragging components
   * ================================================================== */

  let drag = null;

  function beginGateDrag(e, id) {
    const gate = state.circuit.gates.get(id);
    if (!gate) return;
    select(id);
    drag = { id, start: boardPoint(e), gx: gate.x, gy: gate.y, moved: false, before: snapshot() };
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onDragEnd);
  }

  function onDragMove(e) {
    if (!drag) return;
    const gate = state.circuit.gates.get(drag.id);
    if (!gate) return;
    const p = boardPoint(e);
    const dx = p.x - drag.start.x;
    const dy = p.y - drag.start.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    const def = TYPES[gate.type];
    const nx = clamp(Math.round(drag.gx + dx / C), 0, GRID.cols - def.w);
    const ny = clamp(Math.round(drag.gy + dy / C), 0, GRID.rows - def.h);
    if ((nx !== gate.x || ny !== gate.y) && isFree(gate.type, nx, ny, gate.id)) {
      gate.x = nx;
      gate.y = ny;
      gateEls.get(gate.id)?.g.setAttribute('transform', `translate(${nx * C} ${ny * C})`);
      updateWireGeometry();
      updateTempWire();
    }
  }

  function onDragEnd(e) {
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragEnd);
    const d = drag;
    drag = null;
    if (!d) return;
    const gate = state.circuit.gates.get(d.id);
    if (!gate) return;
    if (d.moved) {
      if (gate.x !== d.gx || gate.y !== d.gy) {
        state.undo.push(d.before);
        if (state.undo.length > MAX_UNDO) state.undo.shift();
        state.redo.length = 0;
        afterChange();
      }
    } else if (e.type === 'pointerup' && gate.type === 'INPUT') {
      toggleInput(gate.id);
    }
  }

  /* ====================================================================
   * Board pointer events
   * ================================================================== */

  function onBoardPointerDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    state.pointer = boardPoint(e);

    if (state.armedType) { placeArmedAt(state.pointer, e.shiftKey); return; }

    const pinEl = e.target.closest('[data-pin]');
    if (pinEl) { handlePinClick(pinEl.dataset.pin, pinEl.dataset.kind); return; }

    const gateEl = e.target.closest('[data-gate]');
    if (gateEl) {
      if (state.pending) cancelPending();
      beginGateDrag(e, gateEl.dataset.gate);
      return;
    }

    const wireEl = e.target.closest('[data-wire]');
    if (wireEl) { deleteWire(wireEl.dataset.wire); return; }

    if (state.pending) cancelPending();
    select(null);
  }

  function onBoardContextMenu(e) {
    e.preventDefault();
    if (state.pending) { cancelPending(); return; }
    if (state.armedType) { disarmTool(); return; }
    const gateEl = e.target.closest('[data-gate]');
    if (gateEl) { deleteGate(gateEl.dataset.gate); return; }
    const wireEl = e.target.closest('[data-wire]');
    if (wireEl) deleteWire(wireEl.dataset.wire);
  }

  /* ====================================================================
   * Simulation loop
   * ================================================================== */

  function recordHistory() {
    for (const g of state.circuit.gates.values()) {
      if (!LABELLED.has(g.type)) continue;
      let arr = state.history.get(g.id);
      if (!arr) { arr = []; state.history.set(g.id, arr); }
      arr.push(signalOf(state.circuit, g));
      if (arr.length > HIST_LEN) arr.shift();
    }
  }

  function pruneHistory() {
    for (const id of [...state.history.keys()]) if (!state.circuit.gates.has(id)) state.history.delete(id);
  }

  function resetHistory() {
    state.history.clear();
    recordHistory();
  }

  function tickOnce() {
    stepSimulation(state.circuit);
    recordHistory();
    updateSignals();
    drawTiming();
  }

  let rafId = 0;
  let lastFrame = 0;
  let acc = 0;

  function frame(now) {
    if (!state.running) return;
    const interval = 1000 / state.speed;
    acc += Math.min(now - lastFrame, 250); // a backgrounded tab must not trigger a burst of thousands of ticks
    lastFrame = now;
    let steps = 0;
    while (acc >= interval && steps < 8) {
      stepSimulation(state.circuit);
      recordHistory();
      acc -= interval;
      steps++;
    }
    if (acc > interval) acc = interval;
    if (steps) {
      updateSignals();
      drawTiming();
      scheduleSave();
    }
    rafId = requestAnimationFrame(frame);
  }

  function setRunning(run) {
    state.running = run;
    const btn = $('btn-play');
    btn.innerHTML = run ? '&#9208; Pause' : '&#9654; Play';
    btn.classList.toggle('running', run);
    btn.setAttribute('aria-pressed', String(run));
    cancelAnimationFrame(rafId);
    if (run) {
      acc = 0;
      lastFrame = performance.now();
      rafId = requestAnimationFrame(frame);
    } else {
      saveNow();
    }
  }

  function resetSim() {
    state.circuit.reset();
    resetHistory();
    updateSignals();
    drawTiming();
    scheduleSave();
  }

  /* ====================================================================
   * Timing diagram (canvas)
   * ================================================================== */

  const tcanvas = $('timing');
  const tctx = tcanvas.getContext ? tcanvas.getContext('2d') : null;
  const css = getComputedStyle(document.documentElement);
  const COLORS = {
    hi: css.getPropertyValue('--hi').trim() || '#3ddc84',
    lo: '#4a5b72',
    grid: '#1c2733',
    text: '#9fb0c6',
    edge: '#6f819a',
  };

  function probeGates() {
    return [...state.circuit.gates.values()]
      .filter((g) => LABELLED.has(g.type))
      .sort((a, b) => PROBE_ORDER[a.type] - PROBE_ORDER[b.type] || a.y - b.y || a.x - b.x);
  }

  function drawTiming() {
    if (!tctx) return;
    const probes = probeGates();
    const rowH = 28;
    const top = 6;
    const labelW = 78;
    const cssW = Math.max(320, tcanvas.parentElement.clientWidth - 4);
    const cssH = Math.max(rowH, probes.length * rowH) + top * 2;
    const dpr = window.devicePixelRatio || 1;
    if (tcanvas.width !== Math.round(cssW * dpr) || tcanvas.height !== Math.round(cssH * dpr)) {
      tcanvas.width = Math.round(cssW * dpr);
      tcanvas.height = Math.round(cssH * dpr);
      tcanvas.style.width = `${cssW}px`;
      tcanvas.style.height = `${cssH}px`;
    }
    tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    tctx.clearRect(0, 0, cssW, cssH);
    tctx.font = '600 11px ui-monospace, Menlo, Consolas, monospace';
    tctx.textBaseline = 'middle';

    if (!probes.length) {
      tctx.fillStyle = COLORS.text;
      tctx.fillText('Add a Toggle, Clock or LED to see its waveform here.', 8, rowH / 2 + top);
      return;
    }

    const stepW = (cssW - labelW - 10) / HIST_LEN;
    tctx.strokeStyle = COLORS.grid;
    tctx.lineWidth = 1;
    for (let k = 0; k <= HIST_LEN; k += 8) {
      const x = Math.round(labelW + k * stepW) + 0.5;
      tctx.beginPath();
      tctx.moveTo(x, top);
      tctx.lineTo(x, cssH - top);
      tctx.stroke();
    }

    probes.forEach((g, i) => {
      const yTop = top + i * rowH + 6;
      const yBot = top + i * rowH + rowH - 6;
      tctx.fillStyle = COLORS.text;
      tctx.fillText(`${g.label || g.type}`.slice(0, 9), 6, (yTop + yBot) / 2);
      const arr = state.history.get(g.id) || [];
      const n = arr.length;
      tctx.lineWidth = 2;
      for (let k = 0; k < n; k++) {
        const x0 = labelW + (HIST_LEN - n + k) * stepW;
        const x1 = x0 + stepW;
        const y = arr[k] ? yTop : yBot;
        if (k > 0 && arr[k] !== arr[k - 1]) {
          tctx.strokeStyle = COLORS.edge;
          tctx.beginPath();
          tctx.moveTo(x0, yTop);
          tctx.lineTo(x0, yBot);
          tctx.stroke();
        }
        tctx.strokeStyle = arr[k] ? COLORS.hi : COLORS.lo;
        tctx.beginPath();
        tctx.moveTo(x0, y);
        tctx.lineTo(x1, y);
        tctx.stroke();
      }
    });
  }

  /* ====================================================================
   * Persistence: localStorage autosave, JSON export / import
   * ================================================================== */

  let saveTimer = 0;

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.circuit.toJSON()));
    } catch (err) {
      // private mode / quota: autosave is best effort, the app keeps working
    }
  }

  function scheduleSave() {
    if (!saveTimer) saveTimer = setTimeout(saveNow, 500); // throttled, so a fast running sim still saves
  }

  function loadSaved() {
    let raw = null;
    try { raw = localStorage.getItem(STORAGE_KEY); } catch (err) { return null; }
    if (!raw) return null;
    try {
      return Circuit.fromJSON(JSON.parse(raw));
    } catch (err) {
      toast('The autosaved board could not be read, so a fresh demo was loaded', 'error');
      return null;
    }
  }

  function exportJSON() {
    try {
      const text = JSON.stringify(state.circuit.toJSON(), null, 2);
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const a = h('a', { href: url, download: 'logiclab-circuit.json' });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      toast('Exported logiclab-circuit.json');
    } catch (err) {
      toast(`Export failed: ${err.message}`, 'error');
    }
  }

  function readText(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('Could not read that file'));
      fr.readAsText(file);
    });
  }

  async function importFile(file) {
    try {
      const text = await readText(file);
      let data;
      try { data = JSON.parse(text); } catch (err) { throw new Error('That file is not valid JSON'); }
      const circuit = Circuit.fromJSON(data); // throws a readable Error if anything is wrong; nothing changes on failure
      pushUndo();
      replaceCircuit(circuit);
      toast(`Imported ${circuit.gates.size} components and ${circuit.wires.size} wires`);
    } catch (err) {
      toast(`Import failed: ${err.message}`, 'error');
    }
  }

  function replaceCircuit(circuit) {
    state.circuit = circuit;
    state.selectedId = null;
    state.pending = null;
    resetHistory();
    afterChange();
  }

  function loadPreset(key) {
    const p = LogicPresets[key];
    if (!p) return;
    pushUndo();
    replaceCircuit(Circuit.fromJSON(p.build()));
    toast(`${p.title}: ${p.blurb}`);
  }

  function clearBoard() {
    if (!state.circuit.gates.size) return;
    pushUndo();
    replaceCircuit(new Circuit());
    toast('Board cleared. Undo brings it back.');
  }

  /* ====================================================================
   * Wire everything up
   * ================================================================== */

  function isTyping(t) {
    return t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA');
  }

  function init() {
    buildBoard();

    svg.addEventListener('pointerdown', onBoardPointerDown);
    svg.addEventListener('contextmenu', onBoardContextMenu);
    svg.addEventListener('pointermove', (e) => {
      state.pointer = boardPoint(e);
      if (state.pending) updateTempWire();
      if (state.armedType) showGhost(state.pointer);
    });
    svg.addEventListener('pointerleave', () => {
      state.pointer = null;
      if (!paletteDrag) { ghost?.remove(); ghost = null; }
    });

    wirePalette();

    $('btn-play').addEventListener('click', () => setRunning(!state.running));
    $('btn-step').addEventListener('click', () => { if (state.running) setRunning(false); tickOnce(); });
    $('btn-reset').addEventListener('click', resetSim);
    $('speed').addEventListener('input', (e) => {
      state.speed = Number(e.target.value);
      $('speed-out').textContent = `${state.speed} ticks/s`;
    });
    $('btn-undo').addEventListener('click', undo);
    $('btn-redo').addEventListener('click', redo);
    $('btn-export').addEventListener('click', exportJSON);
    $('btn-import').addEventListener('click', () => $('file-input').click());
    $('btn-clear').addEventListener('click', clearBoard);
    $('file-input').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) importFile(f);
      e.target.value = ''; // allow re-importing the same file
    });
    document.querySelectorAll('#presets [data-preset]').forEach((b) => b.addEventListener('click', () => loadPreset(b.dataset.preset)));

    const scroll = $('board-scroll');
    scroll.addEventListener('dragover', (e) => e.preventDefault());
    scroll.addEventListener('drop', (e) => {
      e.preventDefault();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) importFile(f);
    });

    window.addEventListener('keydown', (e) => {
      const typing = isTyping(e.target);
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape') {
        if (state.pending) cancelPending();
        else if (state.armedType) disarmTool();
        else select(null);
        return;
      }
      if (typing) return;
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
      if (mod) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) { e.preventDefault(); deleteGate(state.selectedId); return; }
      if (e.key === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); setRunning(!state.running); return; }
      if (e.key.toLowerCase() === 'n' || e.key === '.') { if (state.running) setRunning(false); tickOnce(); }
    });

    window.addEventListener('resize', drawTiming);
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });

    const saved = loadSaved();
    if (saved) {
      state.circuit = saved;
    } else {
      state.circuit = Circuit.fromJSON(LogicPresets['sr-latch'].build());
      toast('Welcome! The SR latch demo is loaded. Press Play, then click S or R.');
    }
    resetHistory();
    render();
    saveNow();
  }

  init();
})();
