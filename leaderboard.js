(() => {
    "use strict";

    // The server supplies ranks, including ties across pages. The browser manages
    // fetching, rendering, and navigation for the native leaderboard dialog.
    const dialog = document.getElementById("leaderboard-dialog");
    const open = document.getElementById("leaderboard-button");
    const close = document.getElementById("leaderboard-close");
    const status = document.getElementById("leaderboard-status");
    const fileHelp = document.getElementById("leaderboard-file-help");
    const results = document.getElementById("leaderboard-results");
    const players = document.getElementById("leaderboard-players");
    const pagination = document.getElementById("leaderboard-pagination");
    const previous = document.getElementById("leaderboard-previous");
    const next = document.getElementById("leaderboard-next");
    const pageLabel = document.getElementById("leaderboard-page");
    const retry = document.getElementById("leaderboard-retry");
    const numberFormat = new Intl.NumberFormat();
    const formatNumber = value => globalThis.SumshiftI18n?.number(value) ?? numberFormat.format(value);
    const t = (message, values = {}) => globalThis.SumshiftI18n?.t(message, values) ??
        message.replace(/\{(\w+)\}/g, (placeholder, name) => values[name] ?? placeholder);

    let currentPage = 0;
    let pagePlayers = [];
    let hasMore = false;
    let failedPage = null;
    // The controller doubles as a request identity so only the active request can
    // update the dialog, including after close and reopen.
    let currentRequest = null;
    let statusMessage = "";

    function renderStatus() {
        status.textContent = statusMessage ? t(statusMessage) : "";
    }

    function showStatus(message) {
        statusMessage = message;
        renderStatus();
    }

    function cancelRequest() {
        currentRequest?.abort();
        currentRequest = null;
    }

    function updateControls() {
        const busy = currentRequest !== null;
        pagination.hidden = currentPage <= 1 && !hasMore;
        // Keep navigation controls focusable while a page loads. The request guard
        // and page checks enforce the same limits when a player activates them.
        previous.setAttribute("aria-disabled", String(busy || currentPage <= 1));
        next.setAttribute("aria-disabled", String(busy || !hasMore));
        retry.setAttribute("aria-disabled", String(busy));
        retry.hidden = failedPage === null;
        results.setAttribute("aria-busy", String(busy));
    }

    function validPlayer(player) {
        return player && Number.isSafeInteger(player.rank) && player.rank > 0 &&
            typeof player.username === "string" && player.username.length > 0 &&
            Number.isSafeInteger(player.best) && player.best >= 0 &&
            (player.bestStreak === undefined || (Number.isSafeInteger(player.bestStreak) && player.bestStreak >= 0));
    }

    function playerRow(player) {
        const row = document.createElement("tr");
        const rank = row.insertCell();
        // The username labels the row for screen-reader table navigation.
        const username = document.createElement("th");
        username.scope = "row";
        row.append(username);
        const best = row.insertCell();
        const bestStreak = row.insertCell();
        best.className = "leaderboard-number leaderboard-score";
        bestStreak.className = "leaderboard-number";
        rank.textContent = formatNumber(player.rank);
        username.textContent = player.username;
        best.textContent = formatNumber(player.best);
        bestStreak.textContent = formatNumber(player.bestStreak ?? 0);
        return row;
    }

    function renderPage() {
        if (currentPage) {
            pageLabel.textContent = t("Page {page}", { page: formatNumber(currentPage) });
            players.replaceChildren(...pagePlayers.map(playerRow));
        }
    }

    async function loadPage(page) {
        if (currentRequest || !dialog.open) {
            return;
        }
        const request = new AbortController();
        currentRequest = request;
        // A slow request times out. Closing and reopening the dialog also cancels
        // requests so a response cannot change a different dialog session.
        const timeout = setTimeout(() => request.abort(), 5000);
        showStatus("Loading scores…");
        updateControls();

        try {
            const response = await fetch("/api/leaderboard?page=" + page, {
                cache: "no-store",
                credentials: "same-origin",
                redirect: "error",
                signal: request.signal,
            });
            if (!response.ok) {
                throw new Error("Could not get saved scores.");
            }
            const data = await response.json();
            if (data?.page !== page || typeof data.hasMore !== "boolean" ||
                    !Array.isArray(data.players) || !data.players.every(validPlayer)) {
                throw new Error("Invalid leaderboard response.");
            }
            if (currentRequest !== request || !dialog.open) {
                return;
            }

            const moveFocus = document.activeElement === retry;
            // Commit the page only after a successful fetch. A failed request leaves
            // the previous page visible and remembers the target for Retry.
            currentPage = page;
            pagePlayers = data.players;
            hasMore = data.hasMore;
            failedPage = null;
            results.scrollTop = 0;
            renderPage();
            results.hidden = pagePlayers.length === 0;
            showStatus(pagePlayers.length ? "" : page === 1
                ? "No saved scores yet. Sign in and play to add yours."
                : "No saved scores on this page.");
            if (moveFocus) {
                // Retry is about to be hidden. Keep focus on a visible dialog target.
                (results.hidden ? close : results).focus();
            }
        } catch {
            if (currentRequest === request && dialog.open) {
                failedPage = page;
                showStatus("Couldn’t load the leaderboard.");
            }
        } finally {
            clearTimeout(timeout);
            if (currentRequest === request) {
                currentRequest = null;
                updateControls();
            }
        }
    }

    open.addEventListener("click", () => {
        cancelRequest();
        currentPage = 0;
        pagePlayers = [];
        hasMore = false;
        failedPage = null;
        results.hidden = true;
        players.replaceChildren();
        showStatus("");
        updateControls();

        const canFetch = location.protocol === "http:" || location.protocol === "https:";
        // A direct file open can show the dialog and setup help without requesting an API.
        fileHelp.hidden = canFetch;
        dialog.showModal();
        if (canFetch) {
            void loadPage(1);
        }
    });

    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
        if (!dialog.open) {
            cancelRequest();
        }
    });
    previous.addEventListener("click", () => {
        if (currentPage > 1) {
            void loadPage(currentPage - 1);
        }
    });
    next.addEventListener("click", () => {
        if (hasMore) {
            void loadPage(currentPage + 1);
        }
    });
    retry.addEventListener("click", () => {
        if (failedPage !== null) {
            void loadPage(failedPage);
        }
    });
    window.addEventListener("sumshift:language", () => {
        // Format cached ranks and scores again without repeating the page request.
        renderStatus();
        renderPage();
    });
})();
