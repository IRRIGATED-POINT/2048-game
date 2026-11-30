(() => {
  'use strict';

  const engine = globalThis.SumshiftEngine;
  const size = 4;
  const cellCount = size * size;
  const directions = ['up', 'down', 'left', 'right'];
  const corners = [0, size - 1, cellCount - size, cellCount - 1];
  const rolloutCount = 24;
  const rolloutTurns = 7;

  function snakePath(corner, vertical) {
    return Array.from({ length: cellCount }, (_, index) => {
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

  const snakePaths = new Map(corners.map(corner => [
    corner, [snakePath(corner, false), snakePath(corner, true)],
  ]));

  function legalMoves(board) {
    const moves = [];
    for (const direction of directions) {
      const result = engine.previewMove(board, direction);
      if (result) moves.push({ direction, ...result });
    }
    return moves;
  }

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

  function cornerDirection(board, moves) {
    const largest = Math.max(...board);
    const anchored = corners.filter(corner => board[corner] === largest);
    const preferred = anchored.length > 0 ? anchored : corners;
    const keepLargestInCorner = moves.filter(move => {
      const nextLargest = Math.max(...move.board);
      return preferred.some(corner => move.board[corner] === nextLargest);
    });
    const candidates = keepLargestInCorner.length > 0 ? keepLargestInCorner : moves;
    const paths = preferred.flatMap(corner => snakePaths.get(corner));

    return bestDirection(candidates, move => Math.max(...paths.map(path =>
      path.reduce((score, cell, index) =>
        score + (cellCount - index) * Math.log2(Math.max(1, move.board[cell])), 0)
    )));
  }

  function emptyCells(board) {
    const empty = [];
    for (let cell = 0; cell < cellCount; cell += 1) {
      if (board[cell] === 0) empty.push(cell);
    }
    return empty;
  }

  function highestMergePoints(board) {
    let best = 0;
    for (const direction of directions) {
      best = Math.max(best, engine.previewMove(board, direction)?.points ?? 0);
    }
    return best;
  }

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
      board[cell] = 0;

      worst = Math.min(worst, afterTwo, afterFour);
      weightedTotal += 9 * afterTwo + afterFour;
    }

    // Each empty cell is equally likely, with a 90% chance of 2 and 10% of 4.
    return move.points + (useWorstCase ? worst : weightedTotal / (10 * empty.length));
  }

  function sampleSpawn(board, random) {
    const empty = emptyCells(board);
    if (empty.length === 0) return board;

    const spawned = board.slice();
    const cell = empty[Math.floor(random() * empty.length)];
    spawned[cell] = random() < 0.9 ? 2 : 4;
    return spawned;
  }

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

  function chooseMove(board, strategyId, random = Math.random) {
    if (!Array.isArray(board) || board.length !== cellCount) return null;
    const moves = legalMoves(board);

    switch (strategyId) {
      case 'corner': return cornerDirection(board, moves);
      case 'greedy': return bestDirection(moves, move => move.points);
      case 'minimax': return bestDirection(moves, move => twoTurnValue(move, true));
      case 'expectimax': return bestDirection(moves, move => twoTurnValue(move, false));
      case 'monte-carlo': return bestDirection(moves, move => rolloutValue(move, random));
      default: return null;
    }
  }

  globalThis.SumshiftStrategies = Object.freeze({ chooseMove });
})();
