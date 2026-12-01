(() => {
  'use strict';

  /**
   * Random streams shared by the browser and Node.js simulations. The date
   * mapping, seed constants, and draw order determine Daily Challenge boards
   * and should stay stable for saved games and published results.
   */
  const uint32Range = 0x100000000;

  // Require a real calendar date in YYYY-MM-DD form. The ISO round trip
  // catches dates that the parser normalizes, such as February 30.
  // Keep this date-to-seed calculation in sync with `daily.py`.
  function seedForDate(date) {
    if (typeof date !== 'string' || date.length !== 10 ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) {
      return null;
    }
    const timestamp = Date.parse(`${date}T00:00:00Z`);
    if (Number.isNaN(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) {
      return null;
    }
    return (Number(date.replaceAll('-', '')) ^ 0x9e3779b9) >>> 0;
  }

  function createRandom(seed) {
    // Mulberry32 gives identical results in the browser and in Node.js.
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = Math.imul(state ^ (state >>> 15), 1 | state);
      value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
      return ((value ^ (value >>> 14)) >>> 0) / uint32Range;
    };
  }

  // The engine uses this stream for both opening tiles before the first move.
  function initialRandom(seed) {
    return createRandom(seed ^ 0x243f6a88);
  }

  function moveRandom(seed, moveIndex) {
    // Indexing by completed moves preserves the spawn sequence across reloads and undo.
    return createRandom((seed ^ 0x85a308d3) + Math.imul(moveIndex, 0x9e3779b1));
  }

  // Monte Carlo can draw as often as needed without advancing the separate
  // opening and per-move tile-spawn streams.
  function strategyRandom(seed, moveIndex) {
    return createRandom((seed ^ 0x13198a2e) + Math.imul(moveIndex, 0x9e3779b1));
  }

  globalThis.SumshiftDaily = Object.freeze({ seedForDate, initialRandom, moveRandom, strategyRandom });
})();
