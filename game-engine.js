(() => {
  'use strict';

  const SIZE = 4;
  const CELL_COUNT = SIZE * SIZE;
  const GOAL = 2048;
  const ASSIST_LIMIT = 3;
  const positions = new Map([
    ['up', (line, offset) => offset * SIZE + line],
    ['down', (line, offset) => (SIZE - 1 - offset) * SIZE + line],
    ['left', (line, offset) => line * SIZE + offset],
    ['right', (line, offset) => line * SIZE + SIZE - 1 - offset],
  ]);

  function spawnTile(board, random) {
    const empty = [];
    for (let index = 0; index < CELL_COUNT; index += 1) {
      if (board[index] === 0) empty.push(index);
    }
    if (empty.length === 0) return null;

    const index = empty[Math.floor(random() * empty.length)];
    board[index] = random() < 0.9 ? 2 : 4;
    return index;
  }

  function createGame(random = Math.random) {
    const board = Array(CELL_COUNT).fill(0);
    spawnTile(board, random);
    spawnTile(board, random);

    return {
      board,
      score: 0,
      moves: 0,
      assistsUsed: 0,
      rewindUsed: false,
      previous: null,
      goalAcknowledged: false,
      lastSpawn: null,
    };
  }

  function slide(board, direction, captureEffects = false) {
    const position = positions.get(direction);
    if (!position) return null;

    const result = Array(CELL_COUNT).fill(0);
    const effects = captureEffects ? { movements: [], mergedIndices: [] } : null;
    let points = 0;

    for (let line = 0; line < SIZE; line += 1) {
      const tiles = [];
      for (let offset = 0; offset < SIZE; offset += 1) {
        const from = position(line, offset);
        const value = board[from];
        if (value !== 0) tiles.push({ from, value });
      }

      let writeOffset = 0;
      for (let index = 0; index < tiles.length; index += 1) {
        const tile = tiles[index];
        const following = tiles[index + 1];
        const to = position(line, writeOffset);
        effects?.movements.push({ from: tile.from, to, value: tile.value });

        let value = tile.value;
        if (value === following?.value) {
          effects?.movements.push({ from: following.from, to, value: following.value });
          effects?.mergedIndices.push(to);
          value *= 2;
          points += value;
          index += 1;
        }
        result[to] = value;
        writeOffset += 1;
      }
    }

    if (result.every((value, index) => value === board[index])) return null;
    return { board: result, points, ...effects };
  }

  function previewMove(board, direction) {
    return slide(board, direction);
  }

  function assistsRemaining(state) {
    return ASSIST_LIMIT - (state.assistsUsed ?? 0);
  }

  function getStatus({ board, goalAcknowledged }) {
    if (!goalAcknowledged && board.some(value => value >= GOAL)) return 'won';

    for (let index = 0; index < CELL_COUNT; index += 1) {
      const value = board[index];
      const hasRightNeighbor = index % SIZE < SIZE - 1;
      const hasLowerNeighbor = index + SIZE < CELL_COUNT;
      if (value === 0 ||
          (hasRightNeighbor && value === board[index + 1]) ||
          (hasLowerNeighbor && value === board[index + SIZE])) {
        return 'playing';
      }
    }

    return 'lost';
  }

  function moveWithEffects(state, direction, random = Math.random, assisted = false) {
    const canMove = (!assisted || assistsRemaining(state) > 0) && getStatus(state) === 'playing';
    const result = canMove ? slide(state.board, direction, true) : null;
    if (!result) return { state, movements: [], mergedIndices: [] };

    const { board, points, movements, mergedIndices } = result;
    const lastSpawn = spawnTile(board, random);
    const previous = state.rewindUsed ? null : {
      board: state.board,
      score: state.score,
      moves: state.moves,
      goalAcknowledged: state.goalAcknowledged,
    };

    const nextState = {
      board,
      score: state.score + points,
      moves: state.moves + 1,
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

  function rewind(state) {
    if (state.rewindUsed || !state.previous) return state;

    return {
      ...state.previous,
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

  function isSnapshot(value) {
    return Boolean(value &&
      Array.isArray(value.board) &&
      value.board.length === CELL_COUNT &&
      Array.from(value.board).every(isTile) &&
      isCount(value.score) &&
      isCount(value.moves) &&
      typeof value.goalAcknowledged === 'boolean' &&
      (!value.goalAcknowledged || value.board.some(tile => tile >= GOAL))
    );
  }

  function isValidState(value) {
    if (!isSnapshot(value) || typeof value.rewindUsed !== 'boolean') return false;
    if (value.assistsUsed !== undefined && (!isCount(value.assistsUsed) || value.assistsUsed > ASSIST_LIMIT)) {
      return false;
    }

    const { lastSpawn, previous } = value;
    const validSpawn = lastSpawn === null || (
      isCount(lastSpawn) && (value.board[lastSpawn] === 2 || value.board[lastSpawn] === 4)
    );
    const validPrevious = previous === null || (
      !value.rewindUsed &&
      isSnapshot(previous) &&
      previous.moves === value.moves - 1 &&
      previous.score <= value.score
    );

    return validSpawn && validPrevious;
  }

  globalThis.SumshiftEngine = Object.freeze({
    createGame,
    move,
    moveWithEffects,
    previewMove,
    assistsRemaining,
    rewind,
    continueGame,
    getStatus,
    isValidState,
  });
})();
