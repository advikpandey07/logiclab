'use strict';

/* One-click demo circuits, written in the same JSON schema the app exports. */
const LogicPresets = (() => {
  const GRID = (typeof LogicEngine !== 'undefined' ? LogicEngine : require('./engine.js')).GRID;

  // gates: [id, type, x, y, props]   wires: [fromPin, toPin]
  function make(gates, wires) {
    const n = gates.length;
    return {
      format: 'logic-sim',
      version: 1,
      grid: { cols: GRID.cols, rows: GRID.rows },
      tick: 0,
      nextId: n + wires.length + 1,
      gates: gates.map(([id, type, x, y, props = {}]) => ({ id, type, x, y, ...props })),
      wires: wires.map(([from, to], i) => ({ id: `w${n + i + 1}`, from, to })),
    };
  }

  return {
    'sr-latch': {
      title: 'SR Latch',
      blurb: 'Two cross-coupled NOR gates. Toggle S to set Q, toggle R to reset it, release both and Q holds.',
      build: () => make(
        [
          ['g1', 'INPUT', 3, 15, { label: 'S', state: 0, out: 0 }],
          ['g2', 'INPUT', 3, 3, { label: 'R', state: 0, out: 0 }],
          ['g3', 'NOR', 14, 3, { out: 0 }],   // Q
          ['g4', 'NOR', 14, 13, { out: 1 }],  // Q-bar
          ['g5', 'LED', 26, 4, { label: 'Q', out: 0 }],
          ['g6', 'LED', 26, 14, { label: 'Qbar', out: 1 }],
        ],
        [
          ['g2.out', 'g3.in0'], // R -> NOR(Q)
          ['g1.out', 'g4.in1'], // S -> NOR(Qbar)
          ['g3.out', 'g4.in0'], // Q -> NOR(Qbar)   (feedback)
          ['g4.out', 'g3.in1'], // Qbar -> NOR(Q)   (feedback)
          ['g3.out', 'g5.in0'],
          ['g4.out', 'g6.in0'],
        ],
      ),
    },
    'half-adder': {
      title: 'Half Adder',
      blurb: 'SUM = A XOR B, CARRY = A AND B. Flip A and B and step once or twice.',
      build: () => make(
        [
          ['g1', 'INPUT', 3, 4, { label: 'A' }],
          ['g2', 'INPUT', 3, 14, { label: 'B' }],
          ['g3', 'XOR', 14, 3],
          ['g4', 'AND', 14, 12],
          ['g5', 'LED', 26, 4, { label: 'SUM' }],
          ['g6', 'LED', 26, 13, { label: 'CARRY' }],
        ],
        [
          ['g1.out', 'g3.in0'],
          ['g1.out', 'g4.in0'],
          ['g2.out', 'g3.in1'],
          ['g2.out', 'g4.in1'],
          ['g3.out', 'g5.in0'],
          ['g4.out', 'g6.in0'],
        ],
      ),
    },
    oscillator: {
      title: 'Oscillator',
      blurb: 'A NOT gate wired to its own input flips every tick. A clock block drives a second LED. Watch the timing diagram.',
      build: () => make(
        [
          ['g1', 'NOT', 8, 4],
          ['g2', 'LED', 20, 4, { label: 'OSC' }],
          ['g3', 'CLOCK', 3, 14, { label: 'CLK', half: 2 }],
          ['g4', 'LED', 12, 14, { label: 'TICK' }],
        ],
        [
          ['g1.out', 'g1.in0'], // feedback: output back into its own input
          ['g1.out', 'g2.in0'],
          ['g3.out', 'g4.in0'],
        ],
      ),
    },
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = LogicPresets;
