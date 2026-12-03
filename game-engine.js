(() => {
  'use strict';

  /**
   * Shared rules for live games, move previews, and simulations.
   * Boards list cells in row-major order. A zero is an empty cell and
   * tiles hold powers of two. Obstacle mode marks two fixed cells with -1.
   * Treat boards and round states as snapshots so undo can retain them.
   */
  const BOARD_SIZES = Object.freeze([3, 4, 5]);
  const DEFAULT_BOARD_SIZE = 4;
  const GOAL = 2048;
  const TIMED_DURATION_MS = 90_000;
  const ASSIST_LIMIT = 3;
  const OBSTACLE = -1;
  const OBSTACLE_INDICES = Object.freeze([5, 10]);
  const obstacleCells = {
    3: [1, 7],
    4: OBSTACLE_INDICES,
    5: [6, 18],
  };
  const PUZZLES = Object.freeze([
    {
      id: '256-in-8',
      target: 256,
      maxMoves: 8,
      board: [
        64, 8, 0, 0,
        8, 0, 8, 16,
        8, 0, 32, 0,
        16, 64, 32, 0,
      ],
    },
    {
      id: '128-in-5',
      target: 128,
      maxMoves: 5,
      board: [
        0, 32, 0, 16,
        0, 0, 8, 8,
        32, 0, 8, 8,
        0, 16, 0, 0,
      ],
    },
    {
      id: '512-in-10',
      target: 512,
      maxMoves: 10,
      board: [
        0, 64, 32, 32,
        16, 16, 128, 0,
        128, 64, 0, 8,
        8, 8, 8, 0,
      ],
    },
    {
      id: '2048-in-12',
      target: 2048,
      maxMoves: 12,
      board: [
        0, 4, 0, 0,
        4, 0, 8, 16,
        0, 128, 1024, 512,
        32, 0, 256, 64,
      ],
    },
    {
      id: '64-in-4',
      target: 64,
      maxMoves: 4,
      board: [
        0, 8, 0, 0,
        0, 0, 16, 0,
        2, 0, 8, 0,
        16, 8, 8, 0,
      ],
    },
    {
      id: '128-in-6',
      target: 128,
      maxMoves: 6,
      board: [
        2, 4, 8, 8,
        0, 0, 32, 32,
        8, 8, 16, 0,
        0, 0, 0, 16,
      ],
    },
    {
      id: '256-in-7',
      target: 256,
      maxMoves: 7,
      board: [
        0, 8, 0, 8,
        16, 8, 0, 8,
        0, 0, 32, 0,
        2, 16, 128, 32,
      ],
    },
    {
      id: '512-in-8',
      target: 512,
      maxMoves: 8,
      board: [
        16, 0, 0, 128,
        64, 16, 4, 0,
        128, 32, 16, 16,
        2, 32, 64, 0,
      ],
    },
    {
      id: '1024-in-9',
      target: 1024,
      maxMoves: 9,
      board: [
        64, 8, 32, 32,
        0, 128, 32, 64,
        0, 128, 32, 0,
        2, 128, 256, 128,
      ],
    },
    {
      id: '2048-in-10',
      target: 2048,
      maxMoves: 10,
      board: [
        256, 8, 256, 256,
        128, 256, 128, 64,
        128, 0, 256, 128,
        0, 4, 128, 64,
      ],
    },
  ].map(puzzle => Object.freeze({ ...puzzle, board: Object.freeze(puzzle.board) })));

  // Each line is a row or column. Offset zero is the edge tiles move toward.
  // This ordering lets every direction use the same compression and merge pass.
  const positions = new Map([
    ['up', (line, offset, size) => offset * size + line],
    ['down', (line, offset, size) => (size - 1 - offset) * size + line],
    ['left', (line, offset, size) => line * size + offset],
    ['right', (line, offset, size) => line * size + size - 1 - offset],
  ]);

  function boardSize(board) {
    if (!Array.isArray(board)) return null;
    const size = Math.sqrt(board.length);
    return BOARD_SIZES.includes(size) ? size : null;
  }

  // Mutates a newly allocated board. Each spawn draws a uniform empty cell,
  // then uses a separate draw for the 90% chance of a 2 or 10% chance of a 4.
  function spawnTile(board, random) {
    const empty = [];
    for (let index = 0; index < board.length; index += 1) {
      if (board[index] === 0) empty.push(index);
    }
    if (empty.length === 0) return null;

    const index = empty[Math.floor(random() * empty.length)];
    board[index] = random() < 0.9 ? 2 : 4;
    return index;
  }

  /**
   * Start a round with two tiles. Inject a function returning values in [0, 1)
   * to reproduce the opening. The round carries score, completed moves, merge
   * streaks, assist usage, goal acknowledgement, and at most one undo snapshot.
   */
  function createGame(random = Math.random, mode = 'classic', size = DEFAULT_BOARD_SIZE) {
    const boardWidth = BOARD_SIZES.includes(size) ? size : DEFAULT_BOARD_SIZE;
    const board = Array(boardWidth * boardWidth).fill(0);
    if (mode === 'obstacle') {
      for (const index of obstacleCells[boardWidth]) board[index] = OBSTACLE;
    }
    spawnTile(board, random);
    spawnTile(board, random);
    return initialState(board);
  }

  function createPuzzle(puzzle) {
    return initialState(puzzle.board.slice());
  }

  function initialState(board) {
    return {
      board,
      score: 0,
      moves: 0,
      streak: 0,
      bestStreak: 0,
      assistsUsed: 0,
      rewindUsed: false,
      previous: null,
      goalAcknowledged: false,
      lastSpawn: null,
    };
  }

  function mergeSegment(tiles, position, line, writeOffset, result, effects, size) {
    let points = 0;
    for (let index = 0; index < tiles.length; index += 1) {
      const tile = tiles[index];
      const following = tiles[index + 1];
      const to = position(line, writeOffset, size);
      effects?.movements.push({ from: tile.from, to, value: tile.value });

      let value = tile.value;
      if (value === following?.value) {
        effects?.movements.push({ from: following.from, to, value: following.value });
        effects?.mergedIndices.push(to);
        value *= 2;
        points += value;
        // Consume the second source. The merged value cannot merge again on this slide.
        index += 1;
      }
      result[to] = value;
      writeOffset += 1;
    }
    return points;
  }

  /**
   * Slide the board and count merge points before spawning. A null result
   * means the direction was unknown or the board stayed the same.
   * Animation data records every source tile, including stationary ones.
   * The two inputs of a merge share a destination in `mergedIndices`.
   */
  function slide(board, direction, captureEffects = false) {
    const position = positions.get(direction);
    const size = boardSize(board);
    if (!position || size === null) return null;

    const result = Array(board.length).fill(0);
    const effects = captureEffects ? { movements: [], mergedIndices: [] } : null;
    let points = 0;

    for (let line = 0; line < size; line += 1) {
      const tiles = [];
      let segmentStart = 0;
      for (let offset = 0; offset < size; offset += 1) {
        const from = position(line, offset, size);
        const value = board[from];
        if (value === OBSTACLE) {
          points += mergeSegment(tiles, position, line, segmentStart, result, effects, size);
          tiles.length = 0;
          result[from] = OBSTACLE;
          segmentStart = offset + 1;
        } else if (value !== 0) {
          tiles.push({ from, value });
        }
      }
      points += mergeSegment(tiles, position, line, segmentStart, result, effects, size);
    }

    if (result.every((value, index) => value === board[index])) return null;
    return { board: result, points, ...effects };
  }

  // Strategies use this board-only operation on hypothetical positions.
  // Previewing draws no random values and leaves the supplied board intact.
  function previewMove(board, direction) {
    return slide(board, direction);
  }

  function assistsRemaining(state) {
    return ASSIST_LIMIT - (state.assistsUsed ?? 0);
  }

  // The first 2048 pauses play until the player acknowledges the goal.
  // After that, any empty cell or matching adjacent pair keeps play going.
  function getStatus({ board, moves, goalAcknowledged }, puzzle = null) {
    const size = boardSize(board);
    if (size === null) return 'lost';
    if (puzzle) {
      if (board.some(value => value >= puzzle.target)) return 'won';
      if (moves >= puzzle.maxMoves) return 'lost';
    } else if (!goalAcknowledged && board.some(value => value >= GOAL)) {
      return 'won';
    }

    for (let index = 0; index < board.length; index += 1) {
      const value = board[index];
      if (value === OBSTACLE) continue;
      // Checking only the right and lower neighbors visits each pair once.
      const hasRightNeighbor = index % size < size - 1;
      const hasLowerNeighbor = index + size < board.length;
      if (value === 0 ||
          (hasRightNeighbor && value === board[index + 1]) ||
          (hasLowerNeighbor && value === board[index + size])) {
        return 'playing';
      }
    }

    return 'lost';
  }

  /**
   * A legal move commits the slid board and advances the move count.
   * Regular rounds also spawn a new tile.
   * If the move cannot proceed, return the original state by reference with
   * empty effects. Callers use identity to avoid saving or animating no-ops.
   * An assisted move uses one assist only when the board changes.
   */
  function moveWithEffects(state, direction, random = Math.random, assisted = false, puzzle = null) {
    const canMove = (!assisted || assistsRemaining(state) > 0) && getStatus(state, puzzle) === 'playing';
    const result = canMove ? slide(state.board, direction, true) : null;
    if (!result) return { state, movements: [], mergedIndices: [] };

    const { board, points, movements, mergedIndices } = result;
    const lastSpawn = puzzle ? null : spawnTile(board, random);
    const outgoingStreak = state.streak ?? 0;
    const streak = mergedIndices.length > 0 ? outgoingStreak + 1 : 0;
    // Keep just the last playable position. `slide` allocated a new board,
    // so this snapshot can safely retain the outgoing board by reference.
    const previous = state.rewindUsed ? null : {
      board: state.board,
      score: state.score,
      moves: state.moves,
      streak: outgoingStreak,
      goalAcknowledged: state.goalAcknowledged,
    };

    const nextState = {
      board,
      score: state.score + points,
      moves: state.moves + 1,
      streak,
      bestStreak: Math.max(state.bestStreak ?? 0, streak),
      assistsUsed: (state.assistsUsed ?? 0) + (assisted ? 1 : 0),
      rewindUsed: state.rewindUsed,
      previous,
      goalAcknowledged: state.goalAcknowledged,
      lastSpawn,
    };
    return { state: nextState, movements, mergedIndices };
  }

  function move(state, direction, random = Math.random) {
    return moveWithEffects(state, direction, random).state;
  }

  // Undo restores the position, score, and current streak. The best streak
  // and the number of used assists remain records for the whole round.
  function rewind(state) {
    if (state.rewindUsed || !state.previous) return state;

    return {
      ...state.previous,
      streak: state.previous.streak ?? 0,
      bestStreak: state.bestStreak ?? 0,
      assistsUsed: state.assistsUsed ?? 0,
      rewindUsed: true,
      previous: null,
      lastSpawn: null,
    };
  }

  function continueGame(state) {
    if (getStatus(state) !== 'won') return state;
    return { ...state, assistsUsed: state.assistsUsed ?? 0, goalAcknowledged: true, lastSpawn: null };
  }

  function isTile(value) {
    return value === 0 || (
      Number.isSafeInteger(value) &&
      value >= 2 &&
      value === 2 ** Math.round(Math.log2(value))
    );
  }

  function isCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  function isValidTimer(timer) {
    if (!timer || typeof timer !== 'object') return false;
    const { startedAt, endedAt } = timer;
    if (startedAt === null) return endedAt === null;
    if (!isCount(startedAt) || startedAt > Number.MAX_SAFE_INTEGER - TIMED_DURATION_MS) return false;
    return endedAt === null || (
      isCount(endedAt) && endedAt >= startedAt && endedAt <= startedAt + TIMED_DURATION_MS
    );
  }

  function remainingTimedMs(timer, now = Date.now()) {
    if (timer.startedAt === null) return TIMED_DURATION_MS;
    const elapsed = Math.max(0, (timer.endedAt ?? now) - timer.startedAt);
    return Math.max(0, TIMED_DURATION_MS - elapsed);
  }

  function finishTimer(timer, now = Date.now()) {
    if (timer.startedAt === null || timer.endedAt !== null) return timer;
    const endedAt = Math.max(timer.startedAt, Math.min(now, timer.startedAt + TIMED_DURATION_MS));
    return { startedAt: timer.startedAt, endedAt };
  }

  function largestTileOn(board) {
    return Array.isArray(board) ? board.reduce((largest, value) => isTile(value) ? Math.max(largest, value) : largest, 0) : 0;
  }

  function isValidStats(stats) {
    return Boolean(stats && isTile(stats.largestTile) &&
      (stats.bestStreak === undefined || isCount(stats.bestStreak)) &&
      (stats.first2048Moves === null || (
        stats.largestTile >= GOAL && isCount(stats.first2048Moves) && stats.first2048Moves > 0
      )));
  }

  // A legacy save can recover the exact count only when its undo snapshot shows the crossing.
  function statsForRound(round) {
    const current = largestTileOn(round?.board);
    const previous = largestTileOn(round?.previous?.board);
    const reachedOnLastMove = current >= GOAL && previous < GOAL && Array.isArray(round?.previous?.board) &&
      isCount(round.previous.moves) && isCount(round.moves) && round.moves === round.previous.moves + 1;
    return {
      largestTile: Math.max(current, previous),
      first2048Moves: reachedOnLastMove ? round.moves : null,
      bestStreak: isCount(round?.bestStreak) ? round.bestStreak : 0,
    };
  }

  function mergeStats(...records) {
    let largestTile = 0;
    let first2048Moves = null;
    let bestStreak = 0;
    for (const stats of records) {
      if (!isValidStats(stats)) continue;
      largestTile = Math.max(largestTile, stats.largestTile);
      first2048Moves ??= stats.first2048Moves;
      bestStreak = Math.max(bestStreak, stats.bestStreak ?? 0);
    }
    return { largestTile, first2048Moves, bestStreak };
  }

  function updateStats(stats, round) {
    const current = largestTileOn(round.board);
    const reached = stats.largestTile < GOAL && current >= GOAL && round.moves > 0;
    return {
      largestTile: Math.max(stats.largestTile, current),
      first2048Moves: stats.first2048Moves ?? (reached ? round.moves : null),
      bestStreak: Math.max(stats.bestStreak ?? 0, round.bestStreak ?? 0),
    };
  }

  function isSnapshot(value, obstacles, size) {
    return Boolean(value &&
      Array.isArray(value.board) &&
      value.board.length === size * size &&
      Array.from(value.board).every((cell, index) => (
        obstacles?.includes(index) ? cell === OBSTACLE : isTile(cell)
      )) &&
      isCount(value.score) &&
      isCount(value.moves) &&
      (value.streak === undefined || (isCount(value.streak) && value.streak <= value.moves)) &&
      typeof value.goalAcknowledged === 'boolean' &&
      (!value.goalAcknowledged || value.board.some(tile => tile >= GOAL))
    );
  }

  /**
   * Check the shape and internal consistency of a saved round before resuming.
   * Older saves can omit assist and streak records. They start from zero.
   */
  function isValidState(value, mode, size = boardSize(value?.board)) {
    if (!BOARD_SIZES.includes(size)) return false;
    const obstacleMode = mode === undefined
      ? Array.isArray(value?.board) && value.board.includes(OBSTACLE)
      : mode === 'obstacle';
    const obstacles = obstacleMode ? obstacleCells[size] : null;
    if (!isSnapshot(value, obstacles, size) || typeof value.rewindUsed !== 'boolean') return false;
    if (value.assistsUsed !== undefined && (!isCount(value.assistsUsed) || value.assistsUsed > ASSIST_LIMIT)) {
      return false;
    }

    const { lastSpawn, previous, streak, bestStreak } = value;
    const validSpawn = lastSpawn === null || (
      isCount(lastSpawn) && (value.board[lastSpawn] === 2 || value.board[lastSpawn] === 4)
    );
    const validPrevious = previous === null || (
      !value.rewindUsed &&
      isSnapshot(previous, obstacles, size) &&
      previous.moves === value.moves - 1 &&
      previous.score <= value.score
    );

    if (!validSpawn || !validPrevious) return false;
    if (streak === undefined && bestStreak === undefined) return true;
    return isCount(streak) && isCount(bestStreak) && bestStreak >= Math.max(streak, previous?.streak ?? 0) &&
      bestStreak <= value.moves + Number(value.rewindUsed);
  }

  function isValidPuzzleState(round, puzzle) {
    if (!isValidState(round, 'classic', boardSize(puzzle.board)) ||
        round.moves > puzzle.maxMoves || round.lastSpawn !== null) return false;

    const tileTotal = board => board.reduce((total, tile) => total + tile, 0);
    const startingTotal = tileTotal(puzzle.board);
    function matchesPuzzle(snapshot) {
      return !snapshot.goalAcknowledged && tileTotal(snapshot.board) === startingTotal &&
        (snapshot.moves > 0 || (snapshot.score === 0 &&
          snapshot.board.every((tile, index) => tile === puzzle.board[index])));
    }

    return matchesPuzzle(round) && (round.previous === null || matchesPuzzle(round.previous));
  }

  globalThis.SumshiftEngine = Object.freeze({
    BOARD_SIZES,
    DEFAULT_BOARD_SIZE,
    GOAL,
    boardSize,
    OBSTACLE,
    OBSTACLE_INDICES,
    TIMED_DURATION_MS,
    PUZZLES,
    createGame,
    createPuzzle,
    move,
    moveWithEffects,
    previewMove,
    assistsRemaining,
    rewind,
    continueGame,
    getStatus,
    isValidState,
    isValidPuzzleState,
    isValidTimer,
    remainingTimedMs,
    finishTimer,
    isValidStats,
    statsForRound,
    mergeStats,
    updateStats,
  });
})();
