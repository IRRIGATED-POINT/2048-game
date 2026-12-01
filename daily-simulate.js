'use strict';

/**
 * Run a Daily Challenge batch with `node daily-simulate.js <uint32-seed>`.
 * Load the same game rules, strategies, and random streams as the browser.
 * The job writes one JSON report for `daily.py` to validate and store.
 */
require('./game-engine.js');
require('./strategies-engine.js');
require('./daily-random.js');

const engine = globalThis.SumshiftEngine;
const strategies = globalThis.SumshiftStrategies;
const daily = globalThis.SumshiftDaily;
const algorithmIds = ['corner', 'greedy', 'minimax', 'expectimax', 'monte-carlo'];
const runsPerAlgorithm = 5;
const uint32Range = 0x100000000;

// Every strategy gets the same ordered set of five distinct starting seeds.
// The first seed is the board visitors play on the Daily Challenge page.
function simulationSeeds(seed) {
  const seeds = new Set([seed]);
  const random = daily.initialRandom(seed ^ 0xa4093822);
  while (seeds.size < runsPerAlgorithm) {
    seeds.add(Math.floor(random() * uint32Range));
  }
  return [...seeds];
}

/**
 * Play until no legal slide remains. The current move count seeds strategy
 * sampling and tile spawning separately, matching the live Daily Challenge.
 * Acknowledging 2048 lets each run continue through the end of the game.
 */
function playGame(id, seed) {
  let state = engine.createGame(daily.initialRandom(seed));
  while (engine.getStatus(state) === 'playing') {
    const direction = strategies.chooseMove(state.board, id, daily.strategyRandom(seed, state.moves));
    const next = engine.move(state, direction, daily.moveRandom(seed, state.moves));
    // A no-op on a playing board means strategy selection failed.
    // Abort the batch instead of retrying the same unchanged position.
    if (next === state) {
      throw new Error(`${id} could not choose a legal move for seed ${seed}.`);
    }
    state = engine.continueGame(next);
  }
  return { seed, score: state.score, moves: state.moves, largestTile: Math.max(...state.board) };
}

function main() {
  const arg = process.argv[2];
  const seed = Number(arg);
  if (process.argv.length !== 3 || !/^\d+$/.test(arg) || !Number.isInteger(seed) || seed >= uint32Range) {
    console.error('Usage: node daily-simulate.js <uint32-seed>');
    process.exitCode = 1;
    return;
  }

  // Use the per-seed run order for each strategy so results can be compared
  // across the same starting boards. The average is based on all five runs.
  const seeds = simulationSeeds(seed);
  const algorithms = algorithmIds.map(id => {
    const runs = seeds.map(runSeed => playGame(id, runSeed));
    const averageScore = runs.reduce((total, run) => total + run.score, 0) / runs.length;
    return { id, runs, averageScore };
  });
  console.log(JSON.stringify({ seeds, algorithms }));
}

main();
