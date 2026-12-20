[README.md](https://github.com/user-attachments/files/36602738/README.md)
# LogicLab: Digital Logic Simulator

A browser-based circuit workbench in **pure HTML, CSS and vanilla JavaScript** (no graph libraries, no build step). Place gates on a fixed grid, wire them, and simulate feedback circuits such as an SR latch with a **double-buffered tick engine** that cannot overflow the stack.

| | |

# SR latch <img width="1400" height="900" alt="01-sr-latch" src="https://github.com/user-attachments/assets/9958c250-8901-437e-ad18-e20cca29ee72" />
# Oscillator and timing diagram <img width="1400" height="900" alt="03-oscillator-timing" src="https://github.com/user-attachments/assets/9a75762d-f2ed-4cff-a0d0-62bd526a6593" />
# SR latch holding `Q=1` after `S` is released | NOT-loop oscillator + clock with the live timing diagram |

# Half adder <img width="1400" height="900" alt="05-half-adder" src="https://github.com/user-attachments/assets/21de1037-5373-4929-a9aa-b505b68ae2d3" />

**Live site:** deploy by pushing this folder to GitHub and enabling *Settings → Pages → Deploy from branch → main / root*. It is fully static. Opening `index.html` directly from disk also works. Add your Pages URL here.

## Run it

```
open index.html            # or: npx serve .
node engine.test.js        # 12 headless engine tests
```

## Features

* **Components:** AND, OR, NOT, XOR, NAND, NOR, Toggle Input, LED Output, Clock Pulse. NAND, NOR and Clock are extras beyond the required set; NOR is what makes a true 2-gate SR latch possible.
* **Workspace:** 40 × 26 grid (24 px cells), SVG. Click a palette button and click the board, or drag from the palette. Drag components to move them (snaps to the grid, no overlaps).
* **Wiring:** click an output pin, then an input pin (either order works). An input pin takes one wire; a new wire replaces the old one. Click a wire to delete it. `Esc` / right-click cancels.
* **Signals:** HIGH = bright green with glow and thicker wire, LOW = dim grey, on wires, pins, LEDs and switches. LEDs and switches also print `1`/`0`, so state never relies on colour alone.
* **Simulation:** Play / Pause / Step / Reset, tick speed 1 to 60 ticks/s, live tick counter.
* **Persistence:** autosave to `localStorage`, Export / Import JSON (also drag a `.json` onto the board), 3 presets (SR Latch, Half Adder, Oscillator).
* **Extras:** Undo/Redo (Ctrl+Z / Ctrl+Y), live square-wave timing diagram, label editor and clock half-period in the inspector.
* **Shortcuts:** `Space` play/pause · `N` step · `Del` delete selected · right-click deletes a component or wire.

## Files

| File | Role |
|---|---|
| `engine.js` | DOM-free model and simulator: `Circuit`, `evaluateGate`, `propagateFromGate`, `stepSimulation`, JSON validation |
| `presets.js` | Preset circuits written in the export schema |
| `app.js` | SVG rendering, pointer events, run loop, undo, persistence, timing diagram |
| `engine.test.js` | Headless tests (feedback, deletion integrity, JSON, id clashes, validation) |

## The tick loop

```js
function stepSimulation(circuit) {
  const nextTick = circuit.tick + 1;
  const nextStates = new Map();
  for (const gate of circuit.gates.values()) {                 // PHASE 1: read only
    const n = TYPES[gate.type].inputs;
    const inputs = new Array(n);
    for (let i = 0; i < n; i++) inputs[i] = circuit.wireInto.get(inPin(gate.id, i))?.value ?? 0;
    nextStates.set(gate.id, evaluateGate(gate, inputs, nextTick));
  }
  for (const [gateId, outputVal] of nextStates)                // PHASE 2: write only
    propagateFromGate(circuit, gateId, outputVal);
  circuit.tick = nextTick;
}
```

Every gate reads wire values committed at the end of the previous tick; nothing is written until every gate has been evaluated. There is no recursion, so cost is O(gates + wires) per tick and a feedback loop is just another wire. The run loop (`frame` in `app.js`) uses `requestAnimationFrame` with an accumulator, caps catch-up at 8 ticks per frame, and clamps long gaps so a backgrounded tab cannot freeze the page.

Notes on semantics:
* Every gate has a one-tick propagation delay. A chain of *n* gates needs *n* ticks to settle.
* Toggles are *sources*: clicking one updates its output and wires immediately (so the board responds even while paused); everything downstream reacts on the next tick.
* LEDs are pure sinks and mirror their input wire, so they never lag the wire they sit on.
* **Reset** sets every output to 0. A NOR SR latch reset this way starts in the symmetric state `Q = Qbar = 0` and oscillates until `S` or `R` is pulsed. That is genuine metastability, not a bug. The SR Latch preset ships in a stable state (`Q=0, Qbar=1`).

## JSON schema (`format: "logic-sim"`, version 1)

```jsonc
{
  "format": "logic-sim",
  "version": 1,
  "grid": { "cols": 40, "rows": 26 },
  "tick": 12,                  // tick counter (keeps clock phase)
  "nextId": 14,                // next unused numeric id suffix
  "gates": [
    { "id": "g1", "type": "INPUT", "x": 3, "y": 15, "label": "S", "out": 0, "state": 0 },
    { "id": "g4", "type": "NOR",   "x": 14, "y": 13, "label": "", "out": 1 },
    { "id": "g3", "type": "CLOCK", "x": 3, "y": 3, "label": "CLK", "out": 0, "half": 2 }
  ],
  "wires": [
    { "id": "w8", "from": "g1.out", "to": "g4.in1" }
  ]
}
```

* `type`: `AND | OR | XOR | NAND | NOR | NOT | INPUT | CLOCK | LED`. `x`,`y` are grid cells of the top-left corner.
* Pin ids are `<gateId>.out` and `<gateId>.in0` / `.in1`. Wires always go from an `.out` to an `.in`.
* `out` is the committed output so a saved latch comes back in the same state. `state` is the toggle position, `half` the clock half-period in ticks.
* Wire values are **not** stored; they are derived from the driving gate's `out` on load, so they can never disagree.
* Import validates everything (types, ids, pins, one driver per input pin, size limits, clamps positions to the grid) before touching the board. A bad file shows a toast and leaves the circuit untouched.

---

## Question 01: two ticks of an SR latch, and why the second buffer matters

Preset `sr-latch`: `g1`=S, `g2`=R, `g3`=NOR producing Q, `g4`=NOR producing Qbar. Wires: `w7` R→`g3.in0`, `w8` S→`g4.in1`, `w9` Q (`g3.out`)→`g4.in0`, `w10` Qbar (`g4.out`)→`g3.in1`. Start is stable with `Q=0, Qbar=1`, then the user clicks S to 1 (`propagateFromGate` pushes it onto `w8` immediately). These numbers come from running the real code:

**Tick 1** (`circuit.tick` 0 → 1). Phase 1 reads the committed wires `w7=0 w8=1 w9=0 w10=1`:
* `g3`: `inputs = [w7, w10] = [0, 1]` → `nextStates.set('g3', NOR(0,1) = 0)`
* `g4`: `inputs = [w9, w8] = [0, 1]` → `nextStates.set('g4', NOR(0,1) = 0)`

Phase 2 commits: `g3.out=0`, `g4.out=0`, so `w9=0`, `w10=0`. The latch is momentarily `Q=0, Qbar=0`: S has forced Qbar down.

**Tick 2** (1 → 2). Phase 1 now reads `w7=0 w8=1 w9=0 w10=0`:
* `g3`: `inputs = [0, 0]` → `NOR = 1`
* `g4`: `inputs = [w9, w8] = [0, 1]` → `NOR = 0`

Phase 2 commits `g3.out=1`, `g4.out=0`, so `w9=1`, `w10=0`: **Q=1, Qbar=0, set**. On tick 3, `g4` reads `[1,1]` and `g3` reads `[0,0]`, so both keep their outputs. Releasing S changes nothing; the loop `w9`/`w10` holds the bit.

**What breaks without the second buffer.** If each gate wrote its wires as soon as it was evaluated, a gate's result would depend on *iteration order* and gates would see a mix of old and new values from the same tick. I ran the real gates both ways from the symmetric state `Q=Qbar=0, S=R=0`:

* direct updates, order `g3` then `g4`: `[Q,Qbar] = [1, 0]`
* direct updates, order `g4` then `g3`: `[Q,Qbar] = [0, 1]`
* double-buffered (`nextStates`): `[1, 1]` both gates see the same snapshot, so the result is deterministic and independent of `Map` order.

So the latch would "choose" a state purely from insertion order and a saved JSON would behave differently after a reload. Updating in place also removes propagation delay: a signal would race through a whole chain within one tick (the timing diagram and clock would be meaningless), and the only way to make direct updates settle would be to loop until nothing changes, which never terminates for a NOT gate wired to itself. The alternative, recursive `getOutput()`, overflows the stack on the first loop.

## Question 02: deleting a gate, and ID clashes after import

**Deleting a gate with 3 wires.** `deleteGate(id)` in `app.js` calls `pushUndo()` and then `Circuit.removeGate(id)` in `engine.js`:

1. Collects the attached wires from the **indexes**: `wireInto.get('<id>.in0')`, `.in1`, and `wiresFrom.get('<id>.out')` (fan-out list). For 3 wires that is 3 `Wire` objects.
2. For each one `removeWire` does `wires.delete(wire.id)`, removes it from `wireInto` (only if it is still the registered driver) and splices it out of its `wiresFrom[...]` list (deleting the list if empty).
3. `gates.delete(id)`.

Back in `deleteGate`: clears `selectedId` if it was that gate, drops a half-drawn pending wire if it started on that gate, deletes the gate's timing-diagram history, then `afterChange()`. That runs `render()`, which rebuilds the SVG layers (so the 3 `<g data-wire>` elements, the gate group and its pins are gone from the screen), re-routes wires, refreshes signal colours, the inspector, status counts, undo buttons and the timing diagram, and schedules the autosave. A toast reports "Deleted NOR and 3 attached wires".

Any gate that was *reading* one of those wires now finds no entry in `wireInto` and `?.value ?? 0` yields LOW, so nothing dangles. `Circuit.assertIntegrity()` verifies this (every wire endpoint exists and both indexes agree); `engine.test.js` runs it after deleting a gate with exactly 3 wires.

**Import and ID clashes.** IDs come from one counter, `circuit.counter`, via `nextId(prefix)` (`g12`, `w31`, ...). `Circuit.fromJSON` registers each imported id through `addGate`/`addWire`, which call `_bump(id)` to raise the counter to the largest numeric suffix seen. At the end it also applies `max(counter, data.nextId - 1)`, so even a hand-edited file with a stale `nextId` cannot cause a clash. `nextId()` additionally loops `while (gates.has(id) || wires.has(id))`, so an id is only ever returned if it is unused. Duplicate ids *inside* a file are rejected on import. Undo keeps `counter = max(counter, snapshot.counter)` so ids are never recycled either. Test: *"new ids never clash with imported ids"*.

## Checklist against the user stories

All 12 stories are covered, including the optional ones (Clock Pulse, Undo/Redo, timing diagram). The engine tests and a real-Chrome run (placing, wiring, dragging, wire and gate deletion, undo, export, import, bad-file import, autosave reload, presets) finished with **zero console errors**.


## Author
**Advik Pandey**
