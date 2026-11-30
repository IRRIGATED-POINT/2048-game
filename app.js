(() => {
    "use strict";

    const engine = globalThis.SumshiftEngine;
    const storageKey = "sumshift.v1";
    const scoreFormat = new Intl.NumberFormat();
    const directions = new Map([
        ["arrowup", "up"], ["w", "up"],
        ["arrowdown", "down"], ["s", "down"],
        ["arrowleft", "left"], ["a", "left"],
        ["arrowright", "right"], ["d", "right"],
    ]);
    const swipeThreshold = 24;

    const board = document.getElementById("board");
    const score = document.getElementById("score");
    const bestScore = document.getElementById("best");
    const newGame = document.getElementById("new-game");
    const undo = document.getElementById("undo");
    const help = document.getElementById("help");
    const helpDialog = document.getElementById("help-dialog");
    const helpClose = document.getElementById("help-close");
    const endState = document.getElementById("end-state");
    const endTitle = document.getElementById("end-title");
    const endMessage = document.getElementById("end-message");
    const continueButton = document.getElementById("continue-game");
    const playAgain = document.getElementById("play-again");
    const announcement = document.getElementById("announcement");

    function loadSave() {
        try {
            const saved = JSON.parse(localStorage.getItem(storageKey));
            return saved && typeof saved === "object" ? saved : {};
        } catch {
            return {};
        }
    }

    const saved = loadSave();
    let state = engine.isValidState(saved.round) ? saved.round : engine.createGame();
    let best = Number.isSafeInteger(saved.best) && saved.best >= 0 ? saved.best : 0;
    best = Math.max(best, state.score);

    const tiles = state.board.map(() => {
        const cell = document.createElement("div");
        cell.className = "tile";
        cell.setAttribute("role", "img");
        return cell;
    });
    board.replaceChildren(...tiles);

    let gesture = null;

    function save() {
        try {
            localStorage.setItem(storageKey, JSON.stringify({ round: state, best }));
        } catch {
            // The game can still run when the browser blocks local storage.
        }
    }

    function render({ animateSpawn = false, focusEnd = false } = {}) {
        state.board.forEach((value, index) => {
            const tile = tiles[index];
            tile.dataset.value = value;
            tile.textContent = value || "";
            tile.classList.toggle("tile--spawned", animateSpawn && index === state.lastSpawn);
            if (value) {
                const row = Math.floor(index / 4) + 1;
                const column = (index % 4) + 1;
                tile.removeAttribute("aria-hidden");
                tile.setAttribute("aria-label", value + ", row " + row + ", column " + column);
            } else {
                tile.setAttribute("aria-hidden", "true");
                tile.removeAttribute("aria-label");
            }
        });

        score.textContent = scoreFormat.format(state.score);
        bestScore.textContent = scoreFormat.format(best);
        undo.disabled = state.rewindUsed || state.previous === null;

        const status = engine.getStatus(state);
        const won = status === "won";
        endState.hidden = status === "playing";
        continueButton.hidden = !won;

        if (!endState.hidden) {
            endTitle.textContent = won ? "You reached 2048" : "No moves left";
            endMessage.textContent = won
                ? "Keep merging to see how far you can go."
                : undo.disabled
                    ? "Start another round to try again."
                    : "Undo your last move or start another round.";
            if (focusEnd) {
                (won ? continueButton : playAgain).focus({ preventScroll: true });
            }
        }
    }

    function update(next, options) {
        state = next;
        best = Math.max(best, state.score);
        render(options);
        save();
    }

    function announce(message) {
        announcement.textContent = message;
    }

    function describeScore() {
        return "Score " + scoreFormat.format(state.score) + ".";
    }

    function focusBoard() {
        board.focus({ preventScroll: true });
    }

    function move(direction) {
        if (engine.getStatus(state) !== "playing") {
            return;
        }

        const next = engine.move(state, direction);
        if (next !== state) {
            update(next, { animateSpawn: true, focusEnd: true });
            if (engine.getStatus(state) === "playing") {
                announce("Move " + state.moves + ". " + describeScore());
            }
        }
    }

    function startNewGame() {
        update(engine.createGame());
        announce("New game started. " + describeScore());
        focusBoard();
    }

    newGame.addEventListener("click", startNewGame);
    playAgain.addEventListener("click", startNewGame);

    undo.addEventListener("click", () => {
        const next = engine.rewind(state);
        if (next !== state) {
            update(next);
            announce("Last move undone. " + describeScore());
            focusBoard();
        }
    });

    continueButton.addEventListener("click", () => {
        const next = engine.continueGame(state);
        if (next !== state) {
            update(next, { focusEnd: true });
            if (engine.getStatus(state) === "playing") {
                announce("Game resumed. " + describeScore());
                focusBoard();
            }
        }
    });

    help.addEventListener("click", () => helpDialog.showModal());
    helpClose.addEventListener("click", () => helpDialog.close());

    document.addEventListener("keydown", (event) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || helpDialog.open) {
            return;
        }
        const direction = directions.get(event.key.toLowerCase());
        if (direction && engine.getStatus(state) === "playing") {
            event.preventDefault();
            move(direction);
        }
    });

    board.addEventListener("pointerdown", (event) => {
        if (!event.isPrimary || event.button !== 0 || engine.getStatus(state) !== "playing") {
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
        event.target.classList.remove("tile--spawned");
    });

    render();
    save();
})();