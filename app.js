(() => {
    "use strict";

    // Connects the pure game engine to the DOM, input, animation, and the active save.
    // Both regular play and the Daily Challenge use this controller. The challenge
    // supplies a date-specific save and random streams through the shared modules.
    const engine = globalThis.SumshiftEngine;
    const strategies = globalThis.SumshiftStrategies;
    const progress = globalThis.SumshiftProgress;
    const sounds = globalThis.SumshiftSounds;
    const replay = globalThis.SumshiftReplay;
    const daily = globalThis.SumshiftDaily;
    const dailyChallenge = progress.dailyChallenge;
    const scoreFormat = new Intl.NumberFormat();
    const formatNumber = value => globalThis.SumshiftI18n?.number(value) ?? scoreFormat.format(value);
    const t = (message, values = {}, english = message) => globalThis.SumshiftI18n?.t(message, values, english) ??
        english.replace(/\{(\w+)\}/g, (placeholder, name) => values[name] ?? placeholder);
    const keyboardPresets = {
        arrows: { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" },
        wasd: { up: "w", down: "s", left: "a", right: "d" },
    };
    const controlDirections = Object.keys(keyboardPresets.arrows);
    const arrowLabels = new Map([
        ["ArrowUp", { symbol: "↑", message: "Up arrow" }],
        ["ArrowDown", { symbol: "↓", message: "Down arrow" }],
        ["ArrowLeft", { symbol: "←", message: "Left arrow" }],
        ["ArrowRight", { symbol: "→", message: "Right arrow" }],
    ]);
    const controlHints = {
        both: "Use arrow keys, WASD, or swipe to move",
        arrows: "Use arrow keys or swipe to move",
        wasd: "Use WASD or swipe to move",
        custom: "Use custom keys or swipe to move",
    };
    const controlsStorageKey = "sumshift.controls.v1";
    const printableKey = /^[\p{L}\p{N}\p{P}\p{S}]$/u;
    const modifierKeys = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Meta", "Shift"]);
    const swipeThreshold = 24;
    const slideDuration = 130;
    const settleDuration = 60;
    const readyTimer = Object.freeze({ startedAt: null, endedAt: null });
    const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");

    const board = document.getElementById("board");
    const score = document.getElementById("score");
    const bestScore = document.getElementById("best");
    const streakScore = document.getElementById("streak");
    const gameTarget = document.getElementById("game-target");
    const statsButton = document.getElementById("stats-button");
    const statsDialog = document.getElementById("stats-dialog");
    const statsClose = document.getElementById("stats-close");
    const statsContext = document.getElementById("stats-context");
    const statsBest = document.getElementById("stats-best");
    const statsBestStreak = document.getElementById("stats-best-streak");
    const statsLargest = document.getElementById("stats-largest");
    const statsFirst2048 = document.getElementById("stats-first-2048");
    const statsFirst2048Row = document.getElementById("stats-first-2048-row");
    const newGame = document.getElementById("new-game");
    const undo = document.getElementById("undo");
    const gameModePicker = document.getElementById("game-mode-picker");
    const gameMode = document.getElementById("game-mode");
    const boardSizePicker = document.getElementById("board-size-picker");
    const boardSizeSelect = document.getElementById("board-size");
    const obstacleNote = document.getElementById("obstacle-note");
    const puzzlePanel = document.getElementById("puzzle-panel");
    const puzzleSelect = document.getElementById("puzzle-select");
    const puzzleMoves = document.getElementById("puzzle-moves");
    const puzzleMeter = document.getElementById("puzzle-meter");
    const timedPanel = document.getElementById("timed-panel");
    const timedCountdown = document.getElementById("timed-countdown");
    const timedInstruction = document.getElementById("timed-instruction");
    const timedResults = document.getElementById("timed-results");
    const timedFinalScore = document.getElementById("timed-final-score");
    const timedBestScore = document.getElementById("timed-best-score");
    const assistPanel = document.getElementById("strategy-assist");
    const assistStrategy = document.getElementById("assist-strategy");
    const assistMove = document.getElementById("assist-move");
    const assistStatus = document.getElementById("assist-status");
    const assistPreviewButton = document.getElementById("assist-preview-button");
    const assistPreview = document.getElementById("assist-preview");
    const assistPreviewResult = document.getElementById("assist-preview-result");
    const assistPreviewBoard = document.getElementById("assist-preview-board");
    const assistPreviewNote = document.getElementById("assist-preview-note");
    const settingsDialog = document.getElementById("settings-dialog");
    const controlsPreset = document.getElementById("controls-preset");
    const customKeys = document.getElementById("custom-keys");
    const controlsStatus = document.getElementById("controls-status");
    const rebindButtons = Object.fromEntries(controlDirections.map(direction =>
        [direction, document.getElementById("key-" + direction)]));
    const moveKeycaps = document.getElementById("move-keycaps");
    const moveHint = document.getElementById("move-input-hint");
    const moveKeyDescription = document.getElementById("move-key-description");
    const moveKeys = moveKeycaps.querySelectorAll("kbd");
    const help = document.getElementById("help");
    const helpDialog = document.getElementById("help-dialog");
    const helpGoal = document.getElementById("help-goal");
    const helpClose = document.getElementById("help-close");
    const endState = document.getElementById("end-state");
    const endTitle = document.getElementById("end-title");
    const endMessage = document.getElementById("end-message");
    const roundBestStreak = document.getElementById("round-best-streak");
    const continueButton = document.getElementById("continue-game");
    const playAgain = document.getElementById("play-again");
    const replayGame = document.getElementById("replay-game");
    const replayDialog = document.getElementById("replay-dialog");
    const replayClose = document.getElementById("replay-close");
    const replayBoard = document.getElementById("replay-board");
    const replayPrevious = document.getElementById("replay-previous");
    const replayNext = document.getElementById("replay-next");
    const replayLargest = document.getElementById("replay-largest");
    const replayLargestValue = document.getElementById("replay-largest-value");
    const replayScore = document.getElementById("replay-score");
    const replayStep = document.getElementById("replay-step");
    const replayNote = document.getElementById("replay-note");
    const announcement = document.getElementById("announcement");

    let controls = loadControls();
    let capturingDirection = null;
    let controlStatus = null;

    // Normalize printable keys for case-insensitive matching. Named arrow keys
    // remain distinct from printable arrow characters a keyboard might produce.
    function normalizeKey(key) {
        if (arrowLabels.has(key)) {
            return key;
        }
        if (typeof key !== "string" || !printableKey.test(key)) {
            return null;
        }
        const lower = key.toLowerCase();
        return printableKey.test(lower) ? lower : key;
    }

    // The custom mapping survives preset changes. Reject the whole stored mapping
    // if one direction is missing or two directions claim the same key.
    function loadControls() {
        const defaults = { preset: "both", custom: keyboardPresets.arrows };
        try {
            const saved = JSON.parse(localStorage.getItem(controlsStorageKey));
            if (typeof saved?.preset !== "string" || !Object.hasOwn(controlHints, saved.preset)) {
                return defaults;
            }
            const custom = Object.fromEntries(controlDirections.map(direction =>
                [direction, normalizeKey(saved.custom?.[direction])]));
            const keys = Object.values(custom);
            if (keys.includes(null) || new Set(keys).size !== controlDirections.length) {
                return defaults;
            }
            return { preset: saved.preset, custom };
        } catch {
            return defaults;
        }
    }

    function saveControls() {
        try {
            localStorage.setItem(controlsStorageKey, JSON.stringify(controls));
        } catch {
            // The selected keys still apply until the page closes.
        }
    }

    function activeKeys() {
        if (controls.preset === "custom") {
            return controls.custom;
        }
        return controls.preset === "wasd" ? keyboardPresets.wasd : keyboardPresets.arrows;
    }

    function displayKey(key) {
        return arrowLabels.get(key)?.symbol ?? (/^[a-z]$/.test(key) ? key.toUpperCase() : key);
    }

    function spokenKey(key) {
        const arrow = arrowLabels.get(key);
        return arrow ? t(arrow.message) : displayKey(key);
    }

    function renderKeyboardControls() {
        const keys = activeKeys();
        controlsPreset.value = controls.preset;
        customKeys.hidden = controls.preset !== "custom";

        for (const [direction, button] of Object.entries(rebindButtons)) {
            const key = controls.custom[direction];
            button.textContent = displayKey(key);
            button.setAttribute("aria-pressed", String(capturingDirection === direction));
            button.setAttribute("aria-label", t("Change the key for {direction}, currently {key}.", {
                direction: t(direction), key: spokenKey(key),
            }));
        }
        const status = controlStatus ? t(controlStatus.message, {
            direction: controlStatus.direction ? t(controlStatus.direction) : "",
        }) : "";
        if (controlsStatus.textContent !== status) {
            controlsStatus.textContent = status;
        }

        moveKeycaps.dataset.preset = controls.preset;
        ["up", "left", "down", "right"].forEach((direction, index) => {
            moveKeys[index].textContent = displayKey(keys[direction]);
        });
        moveHint.textContent = t(controlHints[controls.preset]);
        if (moveKeyDescription) {
            moveKeyDescription.textContent = controls.preset === "custom"
                ? t("Up uses {up}. Down uses {down}. Left uses {left}. Right uses {right}.",
                    Object.fromEntries(controlDirections.map(direction => [direction, spokenKey(keys[direction])])))
                : "";
        }
    }

    function updateKeyCapture(nextDirection, message, messageDirection = nextDirection) {
        capturingDirection = nextDirection;
        controlStatus = message ? { message, direction: messageDirection } : null;
        renderKeyboardControls();
    }

    // A timed best comes from completed rounds. Resolve an elapsed clock on
    // restore so loading another page never gives an unfinished round more time.
    function normalizeProgress(saved) {
        const puzzle = progress.puzzle;
        const timed = roundMode() === "timed";
        const correctSize = !saved?.round || saved.round.board?.length === boardSize() ** 2;
        const validRound = correctSize && engine.isValidState(saved?.round);
        const matchingMode = correctSize && (puzzle
            ? !saved?.round || engine.isValidPuzzleState(saved.round, puzzle)
            : !validRound || saved.round.board.includes(engine.OBSTACLE) === (roundMode() === "obstacle"));
        const validTimer = timed && engine.isValidTimer(saved?.timer) && (saved.timer.startedAt !== null ||
            (validRound && saved.round.moves === 0 && saved.round.score === 0 && engine.getStatus(saved.round) === "playing"));
        const validSave = validRound && matchingMode && (!timed || validTimer);
        let round = validSave ? saved.round : createRound();
        let timer = timed ? (validSave ? saved.timer : readyTimer) : null;
        if (timer !== null) {
            round = continueTimedRound(round);
            const now = Date.now();
            if (engine.remainingTimedMs(timer, now) === 0 || engine.getStatus(round) === "lost") {
                timer = engine.finishTimer(timer, now);
            }
        }
        const savedBest = matchingMode && Number.isSafeInteger(saved?.best) && saved.best >= 0 ? saved.best : 0;
        const savedStats = matchingMode ? saved?.stats : null;
        const stats = engine.isValidStats(savedStats) ? engine.updateStats(savedStats, round) : engine.statsForRound(round);
        const best = timer !== null && timer.endedAt === null ? savedBest : Math.max(savedBest, round.score);
        return { round, best, stats, ...(timed ? { timer } : {}) };
    }

    function roundMode() {
        return dailyChallenge ? "classic" : progress.mode ?? "classic";
    }

    function boardSize() {
        return progress.boardSize ?? 4;
    }

    function roundStatus() {
        if (timer !== null && timer.endedAt !== null) return "lost";
        return engine.getStatus(state, progress.puzzle);
    }

    function createRound() {
        if (progress.puzzle) return engine.createPuzzle(progress.puzzle);
        return engine.createGame(dailyChallenge ? daily.initialRandom(dailyChallenge.seed) : Math.random, roundMode(), boardSize());
    }

    function continueTimedRound(round) {
        const continued = engine.continueGame(round);
        return continued === round ? round : { ...continued, lastSpawn: round.lastSpawn };
    }

    function renderTimedClock(remaining = engine.remainingTimedMs(timer)) {
        const seconds = Math.ceil(remaining / 1000);
        timedCountdown.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        timedCountdown.dataset.urgent = String(timer.endedAt === null && seconds <= 10);
    }

    function renderTimedControls() {
        timedPanel.hidden = timer === null;
        timedResults.hidden = timer === null || timer.endedAt === null;
        if (timer === null) return;
        renderTimedClock();
        timedInstruction.hidden = timer.startedAt !== null;
        timedFinalScore.textContent = formatNumber(state.score);
        timedBestScore.textContent = formatNumber(best);
    }

    function puzzleDetails(puzzle) {
        return { target: formatNumber(puzzle.target), limit: formatNumber(puzzle.maxMoves) };
    }

    function puzzleName(puzzle) {
        return t("puzzle.option", puzzleDetails(puzzle), "{target} in {limit} moves");
    }

    function renderPuzzleChoices() {
        const options = (engine.PUZZLES ?? []).map(puzzle => {
            const option = document.createElement("option");
            option.value = puzzle.id;
            option.textContent = puzzleName(puzzle);
            return option;
        });
        puzzleSelect.replaceChildren(...options);
    }

    function renderModeControls(status) {
        const puzzle = progress.puzzle;
        gameMode.value = roundMode();
        gameMode.disabled = loadingProgress;
        boardSizePicker.hidden = Boolean(dailyChallenge || puzzle);
        boardSizeSelect.value = String(boardSize());
        boardSizeSelect.disabled = loadingProgress || boardSizePicker.hidden;
        obstacleNote.hidden = gameMode.value !== "obstacle";
        puzzlePanel.hidden = !puzzle;
        assistPanel.hidden = Boolean(puzzle);
        gameTarget.textContent = String(puzzle?.target ?? 2048);

        const restart = dailyChallenge ? t("daily.retry", {}, "Restart challenge") : t("game.new", {}, "New game");
        if (timer !== null) {
            newGame.textContent = t("timed.restart", {}, "Restart timed game");
            playAgain.textContent = t("timed.playAgain", {}, "Play again");
            helpGoal.textContent = t("timed.helpGoal", {}, "Score as much as you can in 90 seconds. The clock starts on your first move.");
            return;
        }
        if (!puzzle) {
            newGame.textContent = playAgain.textContent = restart;
            helpGoal.textContent = t("help.goal", {}, "Reach 2048 before you run out of moves. You can undo one move each round.");
            return;
        }

        const details = puzzleDetails(puzzle);
        puzzleSelect.value = puzzle.id;
        puzzleSelect.disabled = loadingProgress;
        puzzleMoves.textContent = t("puzzle.movesCounter", { ...details, used: formatNumber(state.moves) }, "{used} of {limit} moves used");
        puzzleMeter.max = puzzle.maxMoves;
        puzzleMeter.value = state.moves;
        newGame.textContent = t("puzzle.restart", {}, "Restart puzzle");
        playAgain.textContent = status === "won" ? t("puzzle.replay", {}, "Play again") : t("puzzle.retry", {}, "Retry puzzle");
        helpGoal.textContent = t("puzzle.helpGoal", details,
            "Create a {target} tile in {limit} moves. Only slides that change the board count. You can undo one move per attempt.");
    }

    let { round: state, best, stats, timer = null } = normalizeProgress(progress.loadGuest());

    // Keep the cells fixed in row-major order until the board size changes.
    // A temporary layer animates copies over the fixed positions.
    function createTiles(grid, values = state.board) {
        grid.dataset.boardSize = String(Math.sqrt(values.length));
        const cells = values.map(() => {
            const cell = document.createElement("div");
            cell.className = "tile";
            cell.setAttribute("role", "img");
            return cell;
        });
        grid.replaceChildren(...cells);
        return cells;
    }

    let tiles = createTiles(board);
    let previewTiles = createTiles(assistPreviewBoard);

    let gesture = null;
    let activeMotion = null;
    let bufferedDirection = null;
    let loadingProgress = true;
    let recommendation = null;
    let displayedScore = state.score;
    let displayedStreak = state.streak ?? 0;
    let lastAnnouncement = null;
    let timedTick = null;
    let replayJournal = null;
    let replayView = null;

    function saveSnapshot() {
        return { round: state, best, stats, ...(timer !== null ? { timer } : {}) };
    }

    function stopTimedTick() {
        clearTimeout(timedTick);
        timedTick = null;
    }

    function finishTimedIfExpired(now = Date.now(), { audible = true } = {}) {
        if (timer === null || timer.endedAt !== null || loadingProgress || engine.remainingTimedMs(timer, now) > 0) {
            return false;
        }
        timer = engine.finishTimer(timer, now);
        stopTimedTick();
        stopInput();
        best = Math.max(best, state.score);
        progress.save(saveSnapshot());
        render({ focusEnd: !document.hidden && !isDialogOpen() });
        if (audible && !document.hidden) sounds?.play(["gameOver"]);
        return true;
    }

    // Always calculate from the saved start time. Throttled callbacks, a hidden
    // tab, or a restored page can skip updates without extending the round.
    function refreshTimedClock() {
        stopTimedTick();
        if (loadingProgress || timer === null || timer.startedAt === null || timer.endedAt !== null) return;
        const now = Date.now();
        if (finishTimedIfExpired(now)) return;
        const remaining = engine.remainingTimedMs(timer, now);
        renderTimedClock(remaining);
        timedTick = setTimeout(refreshTimedClock, (remaining - 1) % 1000 + 1);
    }

    // Switching saves invalidates gestures, queued moves, and previews calculated
    // for the outgoing board.
    function stopInput() {
        cancelMotion();
        hidePreview();
        if (gesture && board.hasPointerCapture(gesture.id)) {
            board.releasePointerCapture(gesture.id);
        }
        gesture = null;
    }

    function restore(saved) {
        stopTimedTick();
        stopInput();
        ({ round: state, best, stats, timer = null } = normalizeProgress(saved));
        if (replayDialog.open) replayDialog.close();
        replayJournal = replay?.open(progress.replayKey, state) ?? null;
        lastAnnouncement = null;
        announcement.textContent = "";
        render();
        refreshTimedClock();
        return saveSnapshot();
    }

    function setLoading(loading) {
        loadingProgress = loading;
        if (loadingProgress) {
            stopTimedTick();
            stopInput();
        }
        board.setAttribute("aria-busy", String(loadingProgress));
        render();
        if (!loadingProgress) refreshTimedClock();
    }

    function raiseBest(value, syncedStats) {
        if (Number.isSafeInteger(value) && value > best) {
            best = value;
            bestScore.textContent = formatNumber(best);
            if (timer !== null) timedBestScore.textContent = formatNumber(best);
        }
        if (syncedStats) {
            stats = engine.mergeStats(syncedStats, stats);
        }
        renderStats();
    }

    function renderStrategyControls(status = roundStatus()) {
        const remaining = engine.assistsRemaining(state);
        const unavailable = !strategies || Boolean(progress.puzzle) || loadingProgress || status !== "playing";
        assistStrategy.disabled = unavailable;
        assistPreviewButton.disabled = unavailable || activeMotion !== null;
        assistMove.disabled = assistPreviewButton.disabled || remaining === 0;
        const message = strategies
            ? t(remaining === 1 ? "{count} move left this round" : "{count} moves left this round", {
                count: formatNumber(remaining),
            })
            : t("Restart the server to load strategies.");
        if (assistStatus.textContent !== message) {
            assistStatus.textContent = message;
        }
    }

    // Give occupied tiles both their value and one-based coordinates in the
    // accessible name. Empty cells still occupy space in the visual grid.
    function renderTile(tile, value, index, size = Math.sqrt(state.board.length)) {
        tile.dataset.value = value;
        const obstacle = value === engine.OBSTACLE;
        tile.textContent = obstacle ? "×" : value || "";
        if (value) {
            const row = Math.floor(index / size) + 1;
            const column = (index % size) + 1;
            tile.removeAttribute("aria-hidden");
            const label = obstacle ? "Obstacle, row {row}, column {column}" : "{value}, row {row}, column {column}";
            tile.setAttribute("aria-label", t(label, { value, row, column }));
        } else {
            tile.setAttribute("aria-hidden", "true");
            tile.removeAttribute("aria-label");
        }
    }

    function renderScores() {
        score.textContent = formatNumber(displayedScore);
        bestScore.textContent = formatNumber(best);
        streakScore.textContent = formatNumber(displayedStreak);
    }

    function renderStats() {
        if (!statsDialog.open) return;
        const puzzle = progress.puzzle;
        statsFirst2048Row.hidden = Boolean(puzzle && puzzle.target < 2048);
        if (loadingProgress) {
            statsContext.textContent = t("stats.loading", {}, "Loading stats…");
            statsBest.textContent = statsBestStreak.textContent = statsLargest.textContent = statsFirst2048.textContent = "—";
            statsFirst2048.dataset.empty = "true";
            return;
        }
        const context = dailyChallenge
            ? t("stats.daily", { date: dailyChallenge.date }, "Daily Challenge · {date}")
            : puzzle ? t("stats.puzzle", { challenge: puzzleName(puzzle) }, "Puzzle · {challenge}")
            : timer !== null ? t("game.modeTimed", {}, "90 seconds")
            : roundMode() === "obstacle" ? t("game.modeObstacle", {}, "Obstacle") : t("game.modeClassic", {}, "Classic");
        statsContext.textContent = dailyChallenge || puzzle || boardSize() === 4 ? context
            : t("stats.boardSize", { mode: context, size: formatNumber(boardSize()) }, "{mode} · {size}×{size}");
        statsBest.textContent = formatNumber(best);
        statsBestStreak.textContent = formatNumber(stats.bestStreak ?? 0);
        statsLargest.textContent = formatNumber(stats.largestTile);
        statsFirst2048.dataset.empty = String(stats.first2048Moves === null);
        statsFirst2048.textContent = stats.first2048Moves !== null
            ? formatNumber(stats.first2048Moves)
            : stats.largestTile >= 2048
                ? t("stats.unknown", {}, "Move count unavailable")
                : t("stats.notReached", {}, "Not reached yet");
    }

    function renderEndLabels(status, canUndo) {
        roundBestStreak.textContent = formatNumber(state.bestStreak ?? 0);
        if (timer !== null) {
            endTitle.textContent = engine.remainingTimedMs(timer) === 0
                ? t("timed.timeUp", {}, "Time’s up") : t("No moves left");
            endMessage.textContent = t("timed.finishedMessage", {}, "Your timed round is complete.");
            return;
        }
        const puzzle = progress.puzzle;
        if (puzzle) {
            if (status === "won") {
                endTitle.textContent = t("puzzle.solved", {}, "Puzzle solved");
                endMessage.textContent = t("puzzle.solvedMessage", { ...puzzleDetails(puzzle), used: formatNumber(state.moves) },
                    "You created {target} using {used} of {limit} moves.");
            } else {
                endTitle.textContent = state.moves >= puzzle.maxMoves
                    ? t("puzzle.limitReached", {}, "Move limit reached") : t("No moves left");
                endMessage.textContent = canUndo ? t("puzzle.undoOrRetry", {}, "Undo your last move or retry the puzzle.")
                    : t("puzzle.tryAgain", {}, "Try a different sequence of moves.");
            }
            return;
        }
        endTitle.textContent = t(status === "won" ? "You reached 2048" : "No moves left");
        endMessage.textContent = t(status === "won"
            ? "Keep merging to see how far you can go."
            : canUndo
                ? "Undo your last move or start another round."
                : "Start another round to try again.");
    }

    function canUndoRound() {
        return !state.rewindUsed && state.previous !== null && (timer === null || timer.endedAt === null);
    }

    function renderReplay() {
        if (!replayView) return;
        const { journal, index, tiles, peak } = replayView;
        const frame = replay.frame(journal, index);
        const size = Math.sqrt(frame.board.length);
        frame.board.forEach((value, cell) => renderTile(tiles[cell], value, cell, size));
        const move = formatNumber(frame.moves);
        let label;
        if (frame.action === "undo") {
            label = t("replay.undo", { move }, "Undo · back to move {move}");
        } else if (frame.action) {
            label = t("replay.move", { move, direction: t(frame.action) }, "Move {move} · {direction}");
        } else {
            label = frame.moves === 0 ? t("replay.start", {}, "Starting board")
                : t("replay.resume", { move }, "Saved board at move {move}");
        }
        replayStep.textContent = t("replay.position", {
            label, step: formatNumber(index + 1), total: formatNumber(journal.length),
        }, "{label} · {step} of {total}");
        replayScore.textContent = formatNumber(frame.score);
        replayLargestValue.textContent = formatNumber(peak.value);
        replayPrevious.setAttribute("aria-disabled", String(index === 0));
        replayNext.setAttribute("aria-disabled", String(index === journal.length - 1));
    }

    function jumpInReplay(index) {
        if (!replayView || index === replayView.index || index < 0 || index >= replayView.journal.length) return;
        replayView.index = index;
        renderReplay();
    }

    function render({ animateSpawn = false, mergedIndices = [], focusEnd = false } = {}) {
        if (tiles.length !== state.board.length) {
            tiles = createTiles(board);
            previewTiles = createTiles(assistPreviewBoard);
        }
        state.board.forEach((value, index) => {
            const tile = tiles[index];
            renderTile(tile, value, index);
            tile.classList.toggle("tile--spawned", animateSpawn && index === state.lastSpawn);
            tile.classList.toggle("tile--merged", mergedIndices.includes(index));
        });

        displayedScore = state.score;
        displayedStreak = state.streak ?? 0;
        renderScores();
        renderStats();
        const canUndo = canUndoRound();
        undo.disabled = loadingProgress || !canUndo;
        newGame.disabled = playAgain.disabled = continueButton.disabled = loadingProgress;
        replayGame.disabled = loadingProgress || !replayJournal?.length;

        const status = roundStatus();
        renderModeControls(status);
        renderTimedControls();
        renderStrategyControls(status);
        const canContinue = status === "won" && !progress.puzzle;
        endState.hidden = status === "playing";
        continueButton.hidden = !canContinue;

        if (!endState.hidden) {
            renderEndLabels(status, canUndo);
            if (focusEnd) {
                (canContinue ? continueButton : playAgain).focus({ preventScroll: true });
            }
        }
    }

    // Commit and save the logical move immediately. The visual board can continue
    // showing the previous position until its slide animation finishes.
    function setState(next) {
        hidePreview();
        state = next;
        if (timer === null || timer.endedAt !== null) best = Math.max(best, state.score);
        stats = engine.updateStats(stats, state);
        progress.save(saveSnapshot());
    }

    function update(next, options) {
        cancelMotion();
        setState(next);
        render(options);
    }

    // Capture the values with the announcement so a language change can translate
    // the same event even if the currently displayed board has moved on.
    function announce(message) {
        lastAnnouncement = { message, score: state.score, moves: state.moves, streak: state.streak ?? 0 };
        renderAnnouncement();
    }

    function renderAnnouncement() {
        if (lastAnnouncement) {
            announcement.textContent = t(lastAnnouncement.message, {
                score: formatNumber(lastAnnouncement.score),
                moves: formatNumber(lastAnnouncement.moves),
                streak: formatNumber(lastAnnouncement.streak),
            });
        }
    }

    function focusBoard() {
        board.focus({ preventScroll: true });
    }

    function isDialogOpen() {
        return document.querySelector("dialog[open]") !== null;
    }

    function showMove(mergedIndices, animate, cues = []) {
        render({
            animateSpawn: animate,
            mergedIndices: animate ? mergedIndices : [],
            focusEnd: !document.hidden && !isDialogOpen(),
        });
        if (cues.length && !document.hidden) sounds?.play(cues);
        if (roundStatus() === "playing") {
            announce("Move {moves}. Score {score}. Merge streak {streak}.");
        }
    }

    function removeSlide(motion) {
        if (motion.layer) {
            motion.layer.remove();
            motion.layer = null;
            board.classList.remove("board--sliding");
            motion.animations.forEach(animation => animation.cancel());
        }
    }

    function cancelMotion() {
        bufferedDirection = null;
        if (activeMotion) {
            const motion = activeMotion;
            activeMotion = null;
            clearTimeout(motion.settleTimer);
            removeSlide(motion);
            renderStrategyControls();
        }
    }

    function finishWithoutMotion({ audible = true } = {}) {
        if (activeMotion) {
            const { layer, cues } = activeMotion;
            cancelMotion();
            if (layer !== null) {
                showMove([], false, audible ? cues : []);
            }
        }
    }

    function saveBeforeLeaving() {
        finishTimedIfExpired(Date.now(), { audible: false });
        const direction = bufferedDirection;
        finishWithoutMotion({ audible: false });
        if (direction) move(direction, { animate: false, audible: false });
        void progress.flush();
    }

    // A canceled animation may still settle its promises. The identity check keeps
    // callbacks for an older slide from repainting a restored or restarted game.
    function settleSlide(motion) {
        if (activeMotion !== motion) {
            return;
        }
        removeSlide(motion);
        showMove(motion.mergedIndices, !motionPreference.matches && !document.hidden, motion.cues);
        motion.settleTimer = setTimeout(() => {
            if (activeMotion !== motion) {
                return;
            }
            activeMotion = null;
            renderStrategyControls();
            const direction = bufferedDirection;
            bufferedDirection = null;
            if (direction) {
                move(direction);
            }
        }, settleDuration);
    }

    // Draw one piece for each incoming tile, so both pieces of a merge travel to
    // the same cell before the final merged tile and any new spawn are shown.
    function startSlide({ movements, mergedIndices }, cues) {
        // Grid offsets stay fixed while a previous tile is still scaling into place.
        const cells = tiles.map(tile => ({
            left: tile.offsetLeft,
            top: tile.offsetTop,
            width: tile.offsetWidth,
            height: tile.offsetHeight,
        }));
        const layer = document.createElement("div");
        layer.className = "tile-motion";
        layer.setAttribute("aria-hidden", "true");

        const pieces = movements.map(({ from, to, value }) => {
            const origin = cells[from];
            const target = cells[to];
            const tile = document.createElement("div");
            const moving = from !== to;
            tile.className = moving ? "tile tile--moving tile--in-transit" : "tile tile--moving";
            tile.dataset.value = value;
            tile.textContent = value;
            Object.assign(tile.style, {
                left: origin.left + "px",
                top: origin.top + "px",
                width: origin.width + "px",
                height: origin.height + "px",
            });
            layer.append(tile);
            return { tile, moving, x: target.left - origin.left, y: target.top - origin.top };
        });

        board.append(layer);
        board.classList.add("board--sliding");
        const animations = pieces.filter(piece => piece.moving).map(({ tile, x, y }) =>
            tile.animate(
                [{ transform: "translate(0, 0)" }, { transform: "translate(" + x + "px, " + y + "px)" }],
                { duration: slideDuration, easing: "cubic-bezier(.2, .75, .3, 1)", fill: "forwards" }
            )
        );
        const motion = { layer, animations, mergedIndices, cues, settleTimer: null };
        activeMotion = motion;
        renderStrategyControls();
        Promise.allSettled(animations.map(animation => animation.finished)).then(() => settleSlide(motion));
    }

    // Manual input can replace the one buffered direction during a slide. Assists
    // wait for the board to settle so their recommendation uses the next state.
    function move(direction, { assisted = false, animate = true, audible = true } = {}) {
        const puzzle = progress.puzzle;
        const now = Date.now();
        if (finishTimedIfExpired(now, { audible }) || loadingProgress || isDialogOpen() || (puzzle && assisted) ||
            roundStatus() !== "playing") {
            return false;
        }
        if (activeMotion) {
            if (!assisted) {
                bufferedDirection = direction;
            }
            return false;
        }

        // Index the Daily spawn by the number of completed moves. A retry, reload,
        // or undo can then reproduce the spawn for the same board and direction.
        const random = dailyChallenge ? daily.moveRandom(dailyChallenge.seed, state.moves) : Math.random;
        const effects = engine.moveWithEffects(state, direction, random, assisted, puzzle);
        if (effects.state === state) {
            return false;
        }
        let next = effects.state;
        const firstTimedMove = timer?.startedAt === null;
        if (timer !== null) {
            if (firstTimedMove) timer = { startedAt: now, endedAt: null };
            // Keep the clock and input running through the 2048 milestone.
            next = continueTimedRound(next);
            if (engine.getStatus(next) === "lost") {
                timer = engine.finishTimer(timer, now);
                stopTimedTick();
            }
        }
        const playFeedback = audible && !document.hidden && sounds;
        const cues = [];
        if (playFeedback) {
            // Start the audio context on the input gesture. The cue itself plays
            // when the slide settles, even for the round's first merge.
            sounds.unlock();
            if (effects.mergedIndices.length) {
                cues.push("merge");
                if (next.board.some(tile => tile >= engine.GOAL) && !state.board.some(tile => tile >= engine.GOAL)) {
                    cues.push("goal");
                }
            }
        }
        setState(next);
        if (replayJournal) {
            // Keep the actual spawn and merge outcome, without advancing any RNG
            // or recomputing a move when the player opens the replay.
            const spawned = next.lastSpawn === null ? 0 : next.board[next.lastSpawn];
            const created = effects.mergedIndices.reduce((largest, index) => Math.max(largest, next.board[index]), spawned);
            replay.record(replayJournal, next, direction, created);
        }
        if (playFeedback && roundStatus() === "lost") cues.push("gameOver");
        const showAnimation = animate && !motionPreference.matches && !document.hidden;
        if (showAnimation && typeof board.animate === "function") {
            startSlide(effects, cues);
        } else {
            showMove(effects.mergedIndices, showAnimation, cues);
        }
        if (firstTimedMove) {
            timedInstruction.hidden = true;
            refreshTimedClock();
        }
        return true;
    }

    function startNewGame() {
        if (loadingProgress) {
            return;
        }
        finishTimedIfExpired();
        stopTimedTick();
        if (timer !== null) timer = readyTimer;
        const next = createRound();
        replayJournal = replay?.reset(progress.replayKey, next) ?? null;
        update(next);
        announce("New game started. Score {score}.");
        focusBoard();
    }

    newGame.addEventListener("click", startNewGame);
    playAgain.addEventListener("click", startNewGame);
    replayGame.addEventListener("click", () => {
        if (!replayJournal?.length || loadingProgress || endState.hidden) return;
        bufferedDirection = null;
        const first = replay.frame(replayJournal, 0);
        replayView = {
            journal: replayJournal, index: 0,
            tiles: createTiles(replayBoard, first.board), peak: replay.largest(replayJournal),
        };
        replayNote.hidden = first.moves === 0;
        renderReplay();
        replayDialog.showModal();
    });
    replayPrevious.addEventListener("click", () => jumpInReplay((replayView?.index ?? 0) - 1));
    replayNext.addEventListener("click", () => jumpInReplay((replayView?.index ?? 0) + 1));
    replayLargest.addEventListener("click", () => {
        if (replayView) jumpInReplay(replayView.peak.index);
    });
    replayClose.addEventListener("click", () => replayDialog.close());
    replayDialog.addEventListener("close", () => {
        if (replayDialog.open) return;
        replayView = null;
        if (!endState.hidden && !replayGame.disabled) replayGame.focus({ preventScroll: true });
    });
    replayDialog.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        jumpInReplay((replayView?.index ?? 0) + (event.key === "ArrowLeft" ? -1 : 1));
    });
    gameMode.addEventListener("change", () => {
        if (!dailyChallenge && !loadingProgress) {
            const mode = gameMode.value;
            finishTimedIfExpired();
            void progress.setMode(mode);
            focusBoard();
        }
    });
    boardSizeSelect.addEventListener("change", () => {
        if (!boardSizeSelect.disabled) {
            const size = Number(boardSizeSelect.value);
            finishTimedIfExpired();
            void progress.setBoardSize(size);
            focusBoard();
        }
    });
    puzzleSelect.addEventListener("change", () => {
        if (progress.puzzle && !loadingProgress) {
            void progress.setPuzzle(puzzleSelect.value);
            focusBoard();
        }
    });

    // The preview and assist share one recommendation for this immutable board
    // and selected strategy. Only executing the move can spend the assist.
    function recommendedMove() {
        const board = state.board;
        const strategy = assistStrategy.value;
        if (recommendation?.board !== board || recommendation.strategy !== strategy) {
            // Keep Monte Carlo repeatable for this board and independent of the next live spawn.
            let seed = board.reduce((value, tile) => {
                const exponent = tile === engine.OBSTACLE ? engine.OBSTACLE : Math.log2(tile || 1);
                return Math.imul(value ^ exponent, 16777619);
            }, 2166136261);
            const random = dailyChallenge ? daily.strategyRandom(dailyChallenge.seed, state.moves) : () => {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                return seed / 2 ** 32;
            };
            const direction = strategies.chooseMove(board, strategy, random);
            recommendation = { board, strategy, direction };
        }
        return recommendation.direction;
    }

    function hidePreview() {
        if (assistPreview.hidden) {
            return;
        }
        assistPreview.hidden = true;
        assistPreviewButton.textContent = t("Preview");
        assistPreviewButton.setAttribute("aria-expanded", "false");
    }

    // Render a second board from the engine's slide result before a tile spawns.
    // This path leaves the live board, assist quota, and save untouched.
    function showPreview() {
        const direction = recommendedMove();
        const preview = direction && engine.previewMove(state.board, direction);
        assistPreview.hidden = false;
        assistPreviewButton.textContent = t("Hide preview");
        assistPreviewButton.setAttribute("aria-expanded", "true");
        assistPreviewBoard.hidden = !preview;
        assistPreviewNote.hidden = !preview;
        if (preview) {
            preview.board.forEach((value, index) => renderTile(previewTiles[index], value, index));
            assistPreviewResult.textContent = t("Slide {direction} · +{points} merge points", {
                direction: t(direction),
                points: formatNumber(preview.points),
            });
        } else {
            assistPreviewResult.textContent = t("No legal move to preview.");
        }
    }

    assistPreviewButton.addEventListener("click", () => {
        if (finishTimedIfExpired() || assistPreviewButton.disabled || isDialogOpen()) {
            return;
        }
        if (assistPreview.hidden) {
            showPreview();
        } else {
            hidePreview();
        }
    });

    assistStrategy.addEventListener("change", () => {
        if (!finishTimedIfExpired() && !assistPreview.hidden) {
            showPreview();
        }
    });

    assistMove.addEventListener("click", () => {
        if (finishTimedIfExpired() || assistMove.disabled || isDialogOpen()) {
            return;
        }
        const direction = recommendedMove();
        if (direction && move(direction, { assisted: true }) && roundStatus() === "playing") {
            focusBoard();
        }
    });

    undo.addEventListener("click", () => {
        if (finishTimedIfExpired() || loadingProgress || !canUndoRound()) {
            return;
        }
        const next = engine.rewind(state);
        if (next !== state) {
            update(next);
            if (replayJournal) replay.record(replayJournal, next, "undo");
            announce("Last move undone. Score {score}.");
            focusBoard();
        }
    });

    continueButton.addEventListener("click", () => {
        if (loadingProgress || progress.puzzle || timer !== null) {
            return;
        }
        const next = engine.continueGame(state);
        if (next !== state) {
            update(next, { focusEnd: true });
            if (roundStatus() === "playing") {
                announce("Game resumed. Score {score}.");
                focusBoard();
            } else if (roundStatus() === "lost" && !document.hidden) {
                sounds?.unlock();
                sounds?.play(["gameOver"]);
            }
        }
    });

    help.addEventListener("click", () => {
        bufferedDirection = null;
        helpDialog.showModal();
    });
    helpClose.addEventListener("click", () => helpDialog.close());

    statsButton.addEventListener("click", () => {
        bufferedDirection = null;
        statsDialog.showModal();
        renderStats();
    });
    statsClose.addEventListener("click", () => statsDialog.close());
    statsDialog.addEventListener("close", () => statsButton.focus({ preventScroll: true }));

    controlsPreset.addEventListener("change", () => {
        const preset = controlsPreset.value;
        if (!Object.hasOwn(controlHints, preset)) {
            return;
        }
        controls = { ...controls, preset };
        saveControls();
        updateKeyCapture(null);
    });

    for (const [direction, button] of Object.entries(rebindButtons)) {
        button.addEventListener("click", () => {
            if (capturingDirection === direction) {
                updateKeyCapture(null, "Key change canceled.");
                return;
            }
            button.focus({ preventScroll: true });
            updateKeyCapture(direction, "Press a key for {direction}.");
        });
        button.addEventListener("focusout", () => {
            if (capturingDirection === direction) {
                updateKeyCapture(null, "Key change canceled.");
            }
        });
    }

    settingsDialog.addEventListener("close", () => updateKeyCapture(null));
    // Preserve keyboard activation and focus navigation inside Settings. Escape
    // cancels an active key capture before it can dismiss the whole dialog.
    settingsDialog.addEventListener("keydown", (event) => {
        if (!capturingDirection || event.defaultPrevented || event.isComposing || event.repeat ||
            event.altKey || event.ctrlKey || event.metaKey || modifierKeys.has(event.key)) {
            return;
        }
        if (event.key === "Escape" || event.key === "Tab") {
            if (event.key === "Escape") {
                event.preventDefault();
            }
            updateKeyCapture(null, "Key change canceled.");
            return;
        }
        if (event.key === "Enter" || event.key === " ") {
            return;
        }
        const key = normalizeKey(event.key);
        if (!key) {
            updateKeyCapture(capturingDirection, "Choose a letter, number, symbol, or arrow key.");
            return;
        }

        event.preventDefault();
        const direction = capturingDirection;
        const conflict = controlDirections.find(other => other !== direction && controls.custom[other] === key);
        if (conflict) {
            updateKeyCapture(direction, "That key is already assigned to {direction}.", conflict);
            return;
        }
        controls = { ...controls, custom: { ...controls.custom, [direction]: key } };
        saveControls();
        updateKeyCapture(null, "Key set for {direction}.", direction);
    });

    // Let dialogs, selectors, and browser shortcuts handle their own
    // inputs. Only a recognized movement key in a playable round is consumed.
    document.addEventListener("keydown", (event) => {
        if (loadingProgress || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
            event.target === assistStrategy || event.target === gameMode || event.target === boardSizeSelect ||
            event.target === puzzleSelect || isDialogOpen()) {
            return;
        }
        const key = normalizeKey(event.key);
        const keys = activeKeys();
        const direction = controlDirections.find(candidate => keys[candidate] === key ||
            (controls.preset === "both" && keyboardPresets.wasd[candidate] === key));
        if (direction && roundStatus() === "playing") {
            event.preventDefault();
            move(direction);
        }
    });

    // Capture one pointer from the board so the swipe still resolves if it ends
    // outside the board. A threshold filters taps and the dominant axis wins.
    board.addEventListener("pointerdown", (event) => {
        if (finishTimedIfExpired() || loadingProgress || !event.isPrimary || event.button !== 0 || roundStatus() !== "playing") {
            return;
        }
        gesture = { id: event.pointerId, x: event.clientX, y: event.clientY };
        board.setPointerCapture(event.pointerId);
    });

    board.addEventListener("pointerup", (event) => {
        if (!gesture || gesture.id !== event.pointerId) {
            return;
        }

        const x = event.clientX - gesture.x;
        const y = event.clientY - gesture.y;
        gesture = null;

        if (Math.max(Math.abs(x), Math.abs(y)) >= swipeThreshold) {
            const horizontal = Math.abs(x) >= Math.abs(y);
            const direction = horizontal ? (x > 0 ? "right" : "left") : (y > 0 ? "down" : "up");
            move(direction);
        }
    });

    function cancelGesture(event) {
        if (gesture && gesture.id === event.pointerId) {
            gesture = null;
        }
    }

    board.addEventListener("pointercancel", cancelGesture);
    board.addEventListener("lostpointercapture", cancelGesture);
    board.addEventListener("animationend", (event) => {
        event.target.classList.remove("tile--spawned", "tile--merged");
    });
    window.addEventListener("sumshift:language", () => {
        // Keep the displayed tiles and animation in place while updating their labels.
        tiles.forEach((tile, index) => renderTile(tile, Number(tile.dataset.value), index));
        renderScores();
        renderStats();
        renderReplay();
        renderPuzzleChoices();
        const status = roundStatus();
        renderModeControls(status);
        renderTimedControls();
        renderStrategyControls(status);
        if (!endState.hidden) {
            renderEndLabels(status, canUndoRound());
        }
        if (assistPreview.hidden) {
            assistPreviewButton.textContent = t("Preview");
        } else {
            showPreview();
        }
        renderAnnouncement();
        renderKeyboardControls();
    });
    window.addEventListener("resize", () => finishWithoutMotion());
    window.addEventListener("pagehide", saveBeforeLeaving);
    window.addEventListener("pageshow", refreshTimedClock);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            saveBeforeLeaving();
        } else {
            refreshTimedClock();
        }
    });
    motionPreference.addEventListener?.("change", () => {
        if (motionPreference.matches) {
            finishWithoutMotion();
        }
    });

    assistPreviewButton.textContent = t("Preview");
    renderPuzzleChoices();
    renderKeyboardControls();
    controlsPreset.disabled = false;
    gameModePicker.hidden = Boolean(dailyChallenge);
    if (dailyChallenge) {
        const roundDate = document.getElementById("daily-round-date");
        const resultsLink = document.getElementById("daily-results-link");
        roundDate.dateTime = dailyChallenge.date;
        roundDate.textContent = dailyChallenge.date;
        resultsLink.href = `daily.html?date=${dailyChallenge.date}`;
        document.getElementById("daily-round").hidden = false;
        document.getElementById("daily-link").hidden = true;
        resultsLink.hidden = false;
        document.getElementById("regular-game-link").hidden = false;
    }
    // Install save callbacks before the deferred account script resolves which
    // round belongs to the current visitor.
    progress.attach({ restore, setLoading, raiseBest });
})();
