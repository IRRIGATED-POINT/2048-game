(() => {
    "use strict";

    // Classic and Obstacle each use their own round, best score, and revision per size.
    // Daily Challenge, Puzzle, and timed rounds stay in the browser and are scoped to the player.
    // Signed-in rounds also keep a local cache so play can continue during an outage.
    const engine = globalThis.SumshiftEngine;
    const achievements = globalThis.SumshiftAchievements;
    const puzzles = engine.PUZZLES ?? [];
    const guestKey = "sumshift.v1";
    const modeKey = "sumshift.mode.v1";
    const sizeKey = "sumshift.board-size.v1";
    const puzzlePreferenceKey = "sumshift.puzzle-choice.v1";
    const requestedDate = new URLSearchParams(location.search).get("daily");
    const dailySeed = globalThis.SumshiftDaily?.seedForDate(requestedDate) ?? null;
    const dailyChallenge = dailySeed === null ? null : { date: requestedDate, seed: dailySeed };
    const status = document.getElementById("progress-status");
    const writes = new Map();
    let game;
    let selectedUsername;
    const savedPuzzleId = read(puzzlePreferenceKey);
    let selectedPuzzle = puzzles.find(puzzle => puzzle.id === savedPuzzleId) ?? puzzles[0] ?? null;
    const savedMode = dailyChallenge ? "classic" : read(modeKey);
    let selectedMode = canSelectMode(savedMode) ? savedMode : "classic";
    const savedSize = read(sizeKey);
    let selectedSize = engine.BOARD_SIZES.includes(savedSize) ? savedSize : engine.DEFAULT_BOARD_SIZE;
    let active = null;
    let statusMessage = "";

    function read(key) {
        try {
            return JSON.parse(localStorage.getItem(key));
        } catch {
            return null;
        }
    }

    function write(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch {
            // Account sync can still run when browser storage is unavailable.
            return false;
        }
    }

    function sizeSaveKey(key, size) {
        return size === engine.DEFAULT_BOARD_SIZE ? key : key + `.${size}x${size}`;
    }

    function regularSaveKey(key, mode, size) {
        return sizeSaveKey(mode === "obstacle" ? key + ".obstacle" : key, size);
    }

    function accountSaveKey(username, mode, size) {
        return regularSaveKey("sumshift.account.v1." + username.toLowerCase(), mode, size);
    }

    function canSelectMode(mode) {
        return ["classic", "obstacle", "timed"].includes(mode) || (mode === "puzzle" && selectedPuzzle !== null);
    }

    function boardSizeLocked() {
        return dailyChallenge !== null || selectedMode === "puzzle";
    }

    function currentBoardSize() {
        return boardSizeLocked() ? engine.DEFAULT_BOARD_SIZE : selectedSize;
    }

    function browserProfile(username) {
        return username ? "account." + username.toLowerCase() : "guest";
    }

    function puzzleSaveKey(puzzle, player) {
        return `sumshift.puzzle.v1.${puzzle.id}.${player}`;
    }

    function timedSaveKey(size, player) {
        return sizeSaveKey(`sumshift.timed.v1.${player}`, size);
    }

    function browserSaveKey(username) {
        const player = browserProfile(username);
        if (dailyChallenge) return `sumshift.daily.v1.${dailyChallenge.date}.${player}`;
        if (selectedMode === "puzzle") return puzzleSaveKey(selectedPuzzle, player);
        if (selectedMode === "timed") return timedSaveKey(selectedSize, player);
        return username ? null : regularSaveKey(guestKey, selectedMode, selectedSize);
    }

    function replaySaveKey() {
        if (selectedUsername === undefined) return null;
        const scope = browserSaveKey(selectedUsername) ?? accountSaveKey(selectedUsername, selectedMode, selectedSize);
        return "sumshift.replay.v1." + scope;
    }

    function loadGuest() {
        return read(browserSaveKey(null)) ?? {};
    }

    function renderStatus() {
        const text = statusMessage ? globalThis.SumshiftI18n?.t(statusMessage) ?? statusMessage : "";
        if (status.textContent !== text) status.textContent = text;
        status.hidden = !statusMessage;
    }

    function showStatus(message) {
        statusMessage = message;
        renderStatus();
    }

    function saveInBrowser(key, progress) {
        const saved = read(key);
        if (saved) {
            // A different tab can finish a better score or streak while this round is open.
            const best = Number.isSafeInteger(saved.best) ? Math.max(saved.best, progress.best) : progress.best;
            const stats = mergeProgressStats(progress, saved);
            if (best > progress.best || hasNewStats(stats, progress.stats ?? statsFromBoard(progress))) {
                progress = { ...progress, best, stats };
                game.raiseBest(best, stats);
            }
        }
        showStatus(write(key, progress) ? "Saved in this browser." : "This browser could not save your game.");
    }

    function validRevision(revision) {
        return Number.isSafeInteger(revision) && revision >= 0;
    }

    function validProgress(progress, mode, size) {
        return progress && engine.isValidState(progress.round, mode, size) &&
            Number.isSafeInteger(progress.best) && progress.best >= progress.round.score;
    }

    // Recover milestones from rounds this player still has saved, including
    // solved puzzles that were completed before the badge existed.
    function* savedAchievementRounds(username) {
        const player = browserProfile(username);
        const regularKey = username ? "sumshift.account.v1." + username.toLowerCase() : guestKey;
        for (const size of engine.BOARD_SIZES) {
            for (const mode of ["classic", "obstacle"]) {
                const cached = read(regularSaveKey(regularKey, mode, size));
                const saved = username ? cached?.progress : cached;
                if (validProgress(saved, mode, size)) yield [saved, null];
            }
            const timed = read(timedSaveKey(size, player));
            if (engine.isValidState(timed?.round, "classic", size)) yield [timed, null];
        }
        for (const puzzle of puzzles) {
            const saved = read(puzzleSaveKey(puzzle, player));
            if (engine.isValidPuzzleState(saved?.round, puzzle)) yield [saved, puzzle];
        }
    }

    function observeRound(snapshot, announce) {
        achievements?.observe(snapshot, selectedMode === "puzzle" ? selectedPuzzle : null, announce);
    }

    function restoreRound(saved) {
        const snapshot = game.restore(saved);
        observeRound(snapshot, false);
        return snapshot;
    }

    function statsFromBoard(progress) {
        const measured = engine.statsForRound(progress?.round);
        // A recorded unknown count still describes an older 2048, even if this board just reached one.
        if (engine.isValidStats(progress?.stats)) measured.first2048Moves = null;
        return measured;
    }

    function mergeProgressStats(saved, cached) {
        return engine.mergeStats(saved?.stats, cached?.stats, statsFromBoard(saved), statsFromBoard(cached));
    }

    function hasNewStats(stats, saved) {
        return stats.largestTile > saved.largestTile ||
            (stats.bestStreak ?? 0) > (saved.bestStreak ?? 0) ||
            (stats.first2048Moves !== null && saved.first2048Moves === null);
    }

    function saveCache(account) {
        // Revision is the last server version we know. Pending flags unsaved work.
        // Sent keeps the round from a write whose acknowledgment may be lost, even
        // after subsequent moves have replaced the current local round.
        write(account.key, {
            revision: account.revision,
            progress: account.progress,
            pending: account.pending,
            sent: account.sent,
        });
    }

    function sameSnapshot(left, right) {
        if (!left || !right) {
            return left === right;
        }
        return left.score === right.score && left.moves === right.moves &&
            (left.streak ?? 0) === (right.streak ?? 0) &&
            left.goalAcknowledged === right.goalAcknowledged &&
            left.board.length === right.board.length &&
            left.board.every((value, index) => value === right.board[index]);
    }

    function sameRound(left, right) {
        // Equal boards can have different undo, spawn, or assist state. Compare those
        // fields too, and treat pre-assist saves as having used zero assists.
        return sameSnapshot(left, right) && sameSnapshot(left.previous, right.previous) &&
            left.rewindUsed === right.rewindUsed && left.lastSpawn === right.lastSpawn &&
            (left.bestStreak ?? 0) === (right.bestStreak ?? 0) &&
            (left.assistsUsed ?? 0) === (right.assistsUsed ?? 0);
    }

    function confirmsSentRound(revision, sent, saved) {
        // A later server revision with the same round is consistent with a write
        // that succeeded before its response was lost.
        const round = saved.progress?.round;
        return sent && round && saved.revision > revision && sameRound(sent, round);
    }

    async function request(username, mode, size, payload) {
        const abort = new AbortController();
        const timeout = setTimeout(() => abort.abort(), 5000);
        try {
            const options = { credentials: "same-origin", cache: "no-store", signal: abort.signal };
            if (payload) {
                options.method = "POST";
                options.headers = { "Content-Type": "application/json" };
                options.body = JSON.stringify(payload);
                // Let the browser attempt to finish a write during page dismissal.
                // The account cache still covers requests that do not complete.
                options.keepalive = true;
            }
            const params = new URLSearchParams();
            if (mode === "obstacle") params.set("mode", mode);
            if (size !== engine.DEFAULT_BOARD_SIZE) params.set("size", size);
            const query = params.toString();
            const response = await fetch("/api/progress" + (query ? "?" + query : ""), options);
            if (response.status === 401) {
                return { signInRequired: true };
            }
            // A 409 carries the latest account record for reconciliation just like a
            // success response. Revision zero represents a missing server save.
            if (!response.ok && response.status !== 409) {
                throw new Error("Account save unavailable.");
            }
            const data = await response.json();
            if (data?.username !== username || !validRevision(data.revision) ||
                (data.revision === 0 ? data.progress !== null : !validProgress(data.progress, mode, size))) {
                throw new Error("Invalid account save.");
            }
            return { ...data, conflict: response.status === 409 };
        } finally {
            clearTimeout(timeout);
        }
    }

    async function setAccount(username) {
        if (username === selectedUsername) {
            return;
        }
        selectedUsername = username;
        achievements?.setAccount(username, savedAchievementRounds(username));
        return restoreSelected(username);
    }

    function setMode(mode) {
        if (dailyChallenge || mode === selectedMode || !canSelectMode(mode)) return;
        selectedMode = mode;
        write(modeKey, mode);
        if (selectedUsername !== undefined) return restoreSelected(selectedUsername);
    }

    function setBoardSize(size) {
        if (boardSizeLocked() || size === selectedSize || !engine.BOARD_SIZES.includes(size)) return;
        selectedSize = size;
        write(sizeKey, size);
        if (selectedUsername !== undefined) return restoreSelected(selectedUsername);
    }

    function setPuzzle(id) {
        if (selectedMode !== "puzzle") return;
        const puzzle = puzzles.find(candidate => candidate.id === id);
        if (!puzzle || puzzle === selectedPuzzle) return;
        selectedPuzzle = puzzle;
        write(puzzlePreferenceKey, puzzle.id);
        if (selectedUsername !== undefined) return restoreSelected(selectedUsername);
    }

    function restoreSelected(username) {
        if (active) {
            clearTimeout(active.retry);
        }
        const key = browserSaveKey(username);
        if (key !== null) {
            active = null;
            saveInBrowser(key, restoreRound(read(key)));
            game.setLoading(false);
            return;
        }
        return restoreRegular(username);
    }

    async function restoreRegular(username) {
        const account = {
            username,
            mode: selectedMode,
            size: selectedSize,
            key: accountSaveKey(username, selectedMode, selectedSize),
            revision: 0,
            pending: false,
            progress: null,
            sent: null,
            retry: null,
        };
        active = account;
        game.setLoading(true);
        showStatus("Loading account progress…");

        // A rapid switch back to the same mode and size waits for its previous writer.
        const previousWrite = writes.get(account.key);
        if (previousWrite) {
            await previousWrite;
            if (active !== account) return;
        }
        const candidate = read(account.key);
        const cached = validRevision(candidate?.revision) && validProgress(candidate.progress, account.mode, account.size)
            ? candidate : null;
        const remote = await request(username, account.mode, account.size).catch(() => null);
        // The player may have selected a different save while this was in flight.
        if (active !== account) {
            return;
        }
        const saved = remote?.signInRequired ? null : remote;
        const sent = engine.isValidState(cached?.sent, account.mode, account.size) ? cached.sent : null;
        // Restore from cache when the server has no usable save, or when queued local
        // moves build on the same revision or an earlier round we can confirm landed.
        const useCache = cached && (!saved?.progress || (cached.pending &&
            (cached.revision === saved.revision || confirmsSentRound(cached.revision, sent, saved))));
        const selected = useCache ? cached.progress : saved?.progress;
        // The round can follow either copy. Preserve records from both copies of the save.
        const restored = selected && {
            round: selected.round,
            best: Math.max(selected.best, cached?.progress.best ?? 0, saved?.progress?.best ?? 0),
            stats: mergeProgressStats(saved?.progress, cached?.progress),
        };
        account.progress = restoreRound(restored ?? null);
        account.revision = saved?.revision ?? cached?.revision ?? 0;
        account.sent = cached && account.revision === cached.revision ? sent : null;
        account.pending = !saved?.progress || Boolean(useCache && cached.pending) ||
            account.progress.best > saved.progress.best ||
            hasNewStats(account.progress.stats, mergeProgressStats(saved.progress));
        saveCache(account);
        game.setLoading(false);
        if (remote?.signInRequired) {
            showStatus("Sign in again to sync your game.");
        } else if (account.pending) {
            void flush();
        } else {
            showStatus("Saved to your account.");
        }
    }

    async function sendPending(account) {
        let restoredNewer = false;
        // Let a write drain after switching boards for the same account.
        while (selectedUsername === account.username && account.pending) {
            const previousSent = account.sent;
            // Reconcile a write whose response was lost before sending newer moves.
            const snapshot = { ...account.progress, round: previousSent ?? account.progress.round };
            account.sent = snapshot.round;
            saveCache(account);

            let saved;
            try {
                saved = await request(account.username, account.mode, account.size, {
                    username: account.username,
                    revision: account.revision,
                    progress: snapshot,
                });
            } catch {
                if (active === account) {
                    // Retry transient failures. Session expiry below waits for the
                    // player to sign in again with the pending save still cached.
                    showStatus("Account save pending. Retrying…");
                    account.retry = setTimeout(() => void flush(), 5000);
                }
                return;
            }
            if (selectedUsername !== account.username) {
                return;
            }
            if (saved.signInRequired) {
                if (active === account) showStatus("Sign in again to sync your game.");
                return;
            }

            const confirmedEarlier = confirmsSentRound(account.revision, previousSent, saved);
            account.revision = saved.revision;
            account.sent = null;

            if (saved.progress) {
                const best = Math.max(account.progress.best, saved.progress.best);
                const stats = mergeProgressStats(saved.progress, account.progress);
                // Older servers can acknowledge the round while omitting the optional records.
                const acknowledgedStats = mergeProgressStats(saved.progress,
                    saved.conflict || engine.isValidStats(saved.progress.stats) ? null : snapshot);
                const pendingRecords = best > saved.progress.best || hasNewStats(stats, acknowledgedStats);
                // A competing revision replaces the board with the server round.
                // If it confirms our earlier write, preserve newer local moves and
                // send them against the returned revision. Records carry over either way.
                if (saved.conflict && !confirmedEarlier) {
                    const newer = { round: saved.progress.round, best, stats };
                    account.progress = active === account ? restoreRound(newer) : newer;
                    account.pending = pendingRecords;
                    restoredNewer = true;
                } else {
                    account.pending = saved.conflict || !sameRound(snapshot.round, account.progress.round) ||
                        pendingRecords;
                    account.progress = { round: account.progress.round, best, stats };
                    if (active === account) game.raiseBest(best, stats);
                }
            }
            saveCache(account);
        }
        if (active === account) {
            showStatus(restoredNewer ? "Loaded a newer account save." : "Saved to your account.");
        }
    }

    function flush() {
        const account = active;
        if (!account?.pending) {
            return Promise.resolve();
        }
        if (!writes.has(account.key)) {
            // One sender drains pending snapshots for this account. Moves made while
            // a request is active update account.progress for its next iteration.
            clearTimeout(account.retry);
            showStatus("Saving to your account…");
            const writePending = sendPending(account).finally(() => writes.delete(account.key));
            writes.set(account.key, writePending);
        }
        return writes.get(account.key);
    }

    function save(progress) {
        observeRound(progress, true);
        const key = browserSaveKey(selectedUsername);
        if (key !== null) {
            saveInBrowser(key, progress);
        } else if (active) {
            active.progress = progress;
            active.pending = true;
            saveCache(active);
            void flush();
        }
    }

    window.addEventListener("online", () => void flush());
    window.addEventListener("sumshift:language", renderStatus);
    globalThis.SumshiftProgress = {
        dailyChallenge,
        get mode() { return selectedMode; },
        get boardSize() { return currentBoardSize(); },
        get puzzle() { return selectedMode === "puzzle" ? selectedPuzzle : null; },
        get replayKey() { return replaySaveKey(); },
        loadGuest,
        attach(handlers) {
            // The game supplies restore, loading, and score updates. Keep input
            // gated until authentication selects the initial save context.
            game = handlers;
            game.setLoading(true);
        },
        save,
        setAccount,
        setMode,
        setBoardSize,
        setPuzzle,
        async flush() {
            // Sign-out waits for the active round and any previous board still saving.
            void flush();
            await Promise.all([...writes.values(), achievements?.flush()]);
        },
    };
})();
