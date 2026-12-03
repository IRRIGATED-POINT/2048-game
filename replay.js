(() => {
    "use strict";

    const engine = globalThis.SumshiftEngine;
    const tileCodes = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq";
    const obstacleCode = "#";
    const actionCodes = new Map([
        [null, "-"], ["up", "u"], ["down", "d"], ["left", "l"], ["right", "r"], ["undo", "z"],
    ]);
    const actions = new Map(Array.from(actionCodes, ([action, code]) => [code, action]));

    function encodeTile(value) {
        if (value === engine.OBSTACLE) return obstacleCode;
        if (value === 0) return "0";
        const exponent = Math.log2(value);
        return Number.isSafeInteger(value) && exponent >= 1 && value === 2 ** Math.round(exponent)
            ? tileCodes[Math.round(exponent)] ?? ""
            : "";
    }

    function decodeTile(code) {
        if (code === obstacleCode) return engine.OBSTACLE;
        return code === "0" ? 0 : 2 ** tileCodes.indexOf(code);
    }

    function isCount(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    function capture(round, action = null, createdTile = 0) {
        if (!engine.boardSize(round?.board) || !isCount(round.score) || !isCount(round.moves)) return null;
        const board = round.board.map(encodeTile).join("");
        const created = encodeTile(createdTile);
        if (board.length !== round.board.length || !created || created === obstacleCode ||
            (created !== "0" && !board.includes(created))) return null;
        return { board, score: round.score, moves: round.moves, action, created };
    }

    function format(entry) {
        // One character per cell and base-36 counters keep long rounds compact.
        return [entry.board, entry.score.toString(36), entry.moves.toString(36),
            actionCodes.get(entry.action), entry.created].join(",");
    }

    function readCount(text) {
        if (!/^[0-9a-z]+$/.test(text ?? "")) return null;
        const value = Number.parseInt(text, 36);
        return isCount(value) && value.toString(36) === text ? value : null;
    }

    function sameLayout(board, otherBoard) {
        if (board.length !== otherBoard.length) return false;
        for (let index = 0; index < board.length; index += 1) {
            if ((board[index] === obstacleCode) !== (otherBoard[index] === obstacleCode)) return false;
        }
        return true;
    }

    function follows(previous, entry) {
        if (!previous) return entry.action === null && entry.created === "0";
        if (entry.action === "undo") {
            return entry.moves === previous.moves - 1 && entry.score <= previous.score && entry.created === "0";
        }
        return entry.action !== null && entry.moves === previous.moves + 1 &&
            entry.score >= previous.score && entry.board !== previous.board;
    }

    function readEntries(serialized, current) {
        const entries = [];
        for (const line of serialized.split("\n")) {
            const fields = line.split(",");
            if (fields.length !== 5) return null;
            const [board, scoreText, movesText, actionCode, created] = fields;
            const score = readCount(scoreText);
            const moves = readCount(movesText);
            if (!sameLayout(board, current.board) ||
                Array.from(board).some(code => code !== obstacleCode && !tileCodes.includes(code)) ||
                !actions.has(actionCode) || created.length !== 1 || !tileCodes.includes(created) ||
                (created !== "0" && !board.includes(created)) || score === null || moves === null) return null;
            const entry = { board, score, moves, action: actions.get(actionCode), created };
            if (!follows(entries.at(-1), entry)) return null;
            entries.push(entry);
        }
        const last = entries.at(-1);
        // A conflicting game save must never acquire another round's history.
        if (last?.board !== current.board || last.score !== current.score || last.moves !== current.moves) return null;
        return entries;
    }

    function makeJournal(key, entries, serialized) {
        return { key, entries, serialized, get length() { return entries.length; } };
    }

    function start(key, current) {
        return current ? makeJournal(key, [current], format(current)) : makeJournal(key, [], "");
    }

    function open(key, round) {
        const current = capture(round);
        if (key && current) {
            try {
                const serialized = globalThis.localStorage.getItem(key);
                const entries = serialized && readEntries(serialized, current);
                if (entries) return makeJournal(key, entries, serialized);
            } catch {
                // A replay still works in memory when local storage is unavailable.
            }
        }
        return start(key, current);
    }

    function save(journal) {
        if (!journal.key) return;
        try {
            globalThis.localStorage.setItem(journal.key, journal.serialized);
        } catch {
            // Storage may be blocked or full during play. Keep the replay in memory.
        }
    }

    function reset(key, round) {
        const journal = start(key, capture(round));
        save(journal);
        return journal;
    }

    function record(journal, round, action, createdTile = 0) {
        if (!journal?.length || !actionCodes.has(action) || action === null) return;
        const entry = capture(round, action, createdTile);
        const previous = journal.entries.at(-1);
        if (!entry || !sameLayout(entry.board, previous.board) || !follows(previous, entry)) return;
        journal.entries.push(entry);
        journal.serialized += "\n" + format(entry);
        save(journal);
    }

    function frame(journal, index) {
        if (!isCount(index)) return null;
        const entry = journal?.entries[index];
        return entry ? {
            board: Array.from(entry.board, decodeTile),
            score: entry.score,
            moves: entry.moves,
            action: entry.action,
        } : null;
    }

    function largest(journal) {
        let value = 0;
        let index = 0;
        let creation = null;
        journal.entries.forEach((entry, position) => {
            const maximum = Math.max(0, ...Array.from(entry.board, decodeTile));
            if (maximum > value) {
                value = maximum;
                index = position;
                creation = null;
            }
            if (value > 0 && creation === null && decodeTile(entry.created) === value) creation = position;
        });
        return { index: creation ?? index, value };
    }

    globalThis.SumshiftReplay = Object.freeze({ open, reset, record, frame, largest });
})();
