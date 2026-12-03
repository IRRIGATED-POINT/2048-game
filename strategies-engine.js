(() => {
  'use strict';

  /**
   * Pick a direction using the board and pre-spawn slide results from the
   * game engine. Search never consumes a live game's tile-spawn randomness.
   * Only Monte Carlo uses the random function passed by the caller.
   */
  const engine = globalThis.SumshiftEngine;
  const directions = ['up', 'down', 'left', 'right'];
  const rolloutCount = 24;
  const rolloutTurns = 7;

  // Generate a path that alternates direction across neighboring rows or
  // columns. Mirroring the coordinates moves its start to the chosen corner.
  function snakePath(corner, vertical, size) {
    return Array.from({ length: size * size }, (_, index) => {
      const major = Math.floor(index / size);
      const offset = index % size;
      const minor = major % 2 === 0 ? offset : size - 1 - offset;
      const row = vertical ? minor : major;
      const column = vertical ? major : minor;
      const mirroredRow = corner < size ? row : size - 1 - row;
      const mirroredColumn = corner % size === 0 ? column : size - 1 - column;
      return mirroredRow * size + mirroredColumn;
    });
  }

  const cornerPaths = new Map(engine.BOARD_SIZES.map(size => {
    const cellCount = size * size;
    const corners = [0, size - 1, cellCount - size, cellCount - 1];
    const snakePaths = new Map(corners.map(corner => [
      corner, [snakePath(corner, false, size), snakePath(corner, true, size)],
    ]));
    return [size, { corners, snakePaths }];
  }));

  function legalMoves(board) {
    const moves = [];
    for (const direction of directions) {
      const result = engine.previewMove(board, direction);
      if (result) moves.push({ direction, ...result });
    }
    return moves;
  }

  // Strict comparison keeps the first equally scored move. Candidate order
  // is therefore the tie-breaker for both live advice and recorded simulations.
  function bestDirection(moves, evaluate) {
    let best = null;
    let bestValue = -Infinity;
    for (const move of moves) {
      const value = evaluate(move);
      if (value > bestValue) {
        best = move.direction;
        bestValue = value;
      }
    }
    return best;
  }

  /**
   * Prefer moves that keep the largest tile in its current corner, or bring
   * it to a corner if it has none. Fall back to all legal moves if needed.
   * The weighted snake score favors higher tile exponents near the corner.
   */
  function cornerDirection(board, moves, { corners, snakePaths }) {
    const largest = Math.max(0, ...board);
    const anchored = corners.filter(corner => board[corner] === largest);
    const preferred = anchored.length > 0 ? anchored : corners;
    const keepLargestInCorner = moves.filter(move => {
      const nextLargest = Math.max(0, ...move.board);
      return preferred.some(corner => move.board[corner] === nextLargest);
    });
    const candidates = keepLargestInCorner.length > 0 ? keepLargestInCorner : moves;
    const paths = preferred.flatMap(corner => snakePaths.get(corner));
    const playablePaths = board.includes(engine.OBSTACLE)
      ? paths.map(path => path.filter(cell => board[cell] !== engine.OBSTACLE))
      : paths;

    return bestDirection(candidates, move => Math.max(...playablePaths.map(path =>
      path.reduce((score, cell, index) =>
        score + (path.length - index) * Math.log2(Math.max(1, move.board[cell])), 0)
    )));
  }

  function emptyCells(board) {
    const empty = [];
    for (let cell = 0; cell < board.length; cell += 1) {
      if (board[cell] === 0) empty.push(cell);
    }
    return empty;
  }

  // The follow-up player chooses the best immediate merge. A board with no
  // legal move contributes zero points.
  function highestMergePoints(board) {
    let best = 0;
    for (const direction of directions) {
      best = Math.max(best, engine.previewMove(board, direction)?.points ?? 0);
    }
    return best;
  }

  /**
   * Score the candidate slide and one best player reply after a possible
   * spawn. Minimax picks the spawn with the lowest reply score. Expectimax
   * weights the same replies by their actual spawn probabilities.
   * This shallow search evaluates merge points on the current and next move.
   */
  function twoTurnValue(move, useWorstCase) {
    const board = move.board.slice();
    const empty = emptyCells(board);
    if (empty.length === 0) return move.points + highestMergePoints(board);

    let worst = Infinity;
    let weightedTotal = 0;
    for (const cell of empty) {
      board[cell] = 2;
      const afterTwo = highestMergePoints(board);
      board[cell] = 4;
      const afterFour = highestMergePoints(board);
      // Restore the working copy before trying the next candidate cell.
      board[cell] = 0;

      worst = Math.min(worst, afterTwo, afterFour);
      weightedTotal += 9 * afterTwo + afterFour;
    }

    // Each empty cell is equally likely, with a 90% chance of 2 and 10% of 4.
    return move.points + (useWorstCase ? worst : weightedTotal / (10 * empty.length));
  }

  // Rollouts use the game engine's spawn odds on a copy. Other trials and
  // candidate evaluations can reuse the original pre-spawn board.
  function sampleSpawn(board, random) {
    const empty = emptyCells(board);
    if (empty.length === 0) return board;

    const spawned = board.slice();
    const cell = empty[Math.floor(random() * empty.length)];
    spawned[cell] = random() < 0.9 ? 2 : 4;
    return spawned;
  }

  /**
   * Estimate merge points with 24 sampled continuations. Each trial includes
   * the candidate slide and up to six uniformly chosen legal moves, stopping
   * early if the board has no available move.
   */
  function rolloutValue(firstMove, random) {
    let total = 0;
    for (let trial = 0; trial < rolloutCount; trial += 1) {
      total += firstMove.points;
      let board = sampleSpawn(firstMove.board, random);
      for (let turn = 1; turn < rolloutTurns; turn += 1) {
        const moves = legalMoves(board);
        if (moves.length === 0) break;

        const move = moves[Math.floor(random() * moves.length)];
        total += move.points;
        board = sampleSpawn(move.board, random);
      }
    }
    return total / rolloutCount;
  }

  // Returns a direction string, or null when no candidate or strategy exists.
  // Greedy search scores only the points gained on the candidate move.
  function chooseMove(board, strategyId, random = Math.random) {
    const size = engine.boardSize(board);
    if (size === null) return null;
    const moves = legalMoves(board);

    switch (strategyId) {
      case 'corner': return cornerDirection(board, moves, cornerPaths.get(size));
      case 'greedy': return bestDirection(moves, move => move.points);
      case 'minimax': return bestDirection(moves, move => twoTurnValue(move, true));
      case 'expectimax': return bestDirection(moves, move => twoTurnValue(move, false));
      case 'monte-carlo': return bestDirection(moves, move => rolloutValue(move, random));
      default: return null;
    }
  }

  globalThis.SumshiftStrategies = Object.freeze({ chooseMove });
})();
