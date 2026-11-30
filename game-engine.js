(() => {
  'use strict';

  const SIZE = 4;
  const CELL_COUNT = SIZE * SIZE;
  const GOAL = 2048;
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
      rewindUsed: false,
      previous: null,
      goalAcknowledged: false,
      lastSpawn: null,
    };
  }

  function slide(board, position) {
    const result = Array(CELL_COUNT).fill(0);
    let points = 0;

    for (let line = 0; line < SIZE; line += 1) {
      const values = [];
      for (let offset = 0; offset < SIZE; offset += 1) {
        const value = board[position(line, offset)];
        if (value !== 0) values.push(value);
      }

      let writeOffset = 0;
      for (let index = 0; index < values.length; index += 1) {
        let value = values[index];
        if (value === values[index + 1]) {
          value *= 2;
          points += value;
          index += 1;
        }
        result[position(line, writeOffset)] = value;
        writeOffset += 1;
      }
    }

    return { board: result, points };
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

  function move(state, direction, random = Math.random) {
    const position = positions.get(direction);
    if (!position || getStatus(state) !== 'playing') return state;

    const { board, points } = slide(state.board, position);
    if (board.every((value, index) => value === state.board[index])) return state;

    const lastSpawn = spawnTile(board, random);
    const previous = state.rewindUsed ? null : {
      board: state.board,
      score: state.score,
      moves: state.moves,
      goalAcknowledged: state.goalAcknowledged,
    };

    return {
      board,
      score: state.score + points,
      moves: state.moves + 1,
      rewindUsed: state.rewindUsed,
      previous,
      goalAcknowledged: state.goalAcknowledged,
      lastSpawn,
    };
  }

  function rewind(state) {
    if (state.rewindUsed || !state.previous) return state;

    return {
      ...state.previous,
      rewindUsed: true,
      previous: null,
      lastSpawn: null,
    };
  }

  function continueGame(state) {
    if (getStatus(state) !== 'won') return state;
    return { ...state, goalAcknowledged: true, lastSpawn: null };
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
    rewind,
    continueGame,
    getStatus,
    isValidState,
  });
})();
