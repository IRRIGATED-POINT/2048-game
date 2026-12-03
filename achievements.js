(() => {
    "use strict";

    const engine = globalThis.SumshiftEngine;
    const puzzleIds = engine.PUZZLES.map(puzzle => puzzle.id);
    const requiredPuzzles = 10;
    const button = document.getElementById("achievements-button");
    const dialog = document.getElementById("achievements-dialog");
    const close = document.getElementById("achievements-close");
    const puzzleProgress = document.getElementById("achievement-puzzles-progress");
    const puzzleCount = document.getElementById("achievement-puzzles-count");
    const announcement = document.getElementById("achievement-announcement");
    const milestones = [
        { id: "2048", title: "achievements.first2048", name: "First 2048", earned: record => record.reached2048 },
        { id: "no-undo", title: "achievements.noUndo", name: "No Undo", earned: record => record.noUndo10000 },
        { id: "puzzles", title: "achievements.puzzles", name: "Puzzle Master", earned: record => record.puzzles.length >= requiredPuzzles },
    ].map(badge => ({
        ...badge,
        entry: document.getElementById("achievement-" + badge.id),
        status: document.getElementById("achievement-" + badge.id + "-state"),
    }));
    const emptyRecord = { reached2048: false, noUndo10000: false, puzzles: [] };
    const t = (message, values, english) => globalThis.SumshiftI18n?.t(message, values, english) ??
        english.replace(/\{(\w+)\}/g, (placeholder, name) => values[name] ?? placeholder);
    const number = value => globalThis.SumshiftI18n?.number(value) ?? String(value);
    let player = null;

    function mergeRecords(first, second) {
        const solved = new Set([...first.puzzles, ...second.puzzles]);
        return {
            reached2048: first.reached2048 || second.reached2048,
            noUndo10000: first.noUndo10000 || second.noUndo10000,
            puzzles: puzzleIds.filter(id => solved.has(id)),
        };
    }

    function cleanRecord(value) {
        if (typeof value?.reached2048 !== "boolean" || typeof value.noUndo10000 !== "boolean" ||
            !Array.isArray(value.puzzles)) return null;
        return mergeRecords(emptyRecord, value);
    }

    function covers(record, other) {
        return (record.reached2048 || !other.reached2048) && (record.noUndo10000 || !other.noUndo10000) &&
            other.puzzles.every(id => record.puzzles.includes(id));
    }

    function read(key) {
        try {
            return cleanRecord(JSON.parse(localStorage.getItem(key))) ?? emptyRecord;
        } catch {
            return emptyRecord;
        }
    }

    function render() {
        const record = player?.record ?? emptyRecord;
        for (const badge of milestones) {
            const unlocked = badge.earned(record);
            badge.entry.dataset.unlocked = String(unlocked);
            badge.status.textContent = unlocked ? t("achievements.unlocked", {}, "Unlocked")
                : t("achievements.locked", {}, "Locked");
        }
        const count = Math.min(record.puzzles.length, requiredPuzzles);
        puzzleProgress.value = count;
        puzzleCount.textContent = t("achievements.puzzleCount", { count: number(count), total: number(requiredPuzzles) },
            "{count} of {total} different puzzles completed");
    }

    function publish(record, announce = false) {
        const previous = player.record;
        const stored = read(player.key);
        const next = mergeRecords(mergeRecords(previous, stored), record);
        if (!covers(stored, next)) {
            try {
                localStorage.setItem(player.key, JSON.stringify(next));
            } catch {
                // Account sync can still save unlocks if local storage is unavailable.
            }
        }
        if (covers(previous, next)) return false;
        player.record = next;
        render();
        if (announce) {
            const unlocked = milestones.filter(badge => badge.earned(next) && !badge.earned(previous));
            if (unlocked.length) announcement.textContent = unlocked.map(badge =>
                t("achievements.announce", { badge: t(badge.title, {}, badge.name) }, "Achievement unlocked: {badge}")).join(" ");
        }
        return true;
    }

    function milestoneProgress(saved, puzzle) {
        const { round, stats } = saved;
        return {
            reached2048: (stats?.largestTile ?? 0) >= engine.GOAL || round.board.some(tile => tile >= engine.GOAL),
            noUndo10000: round.score >= 10000 && round.rewindUsed === false,
            puzzles: puzzle && engine.getStatus(round, puzzle) === "won" ? [puzzle.id] : [],
        };
    }

    async function request(owner, achievements) {
        const abort = new AbortController();
        const timeout = setTimeout(() => abort.abort(), 5000);
        try {
            const options = { credentials: "same-origin", cache: "no-store", signal: abort.signal };
            if (achievements) {
                options.method = "POST";
                options.headers = { "Content-Type": "application/json" };
                options.body = JSON.stringify({ username: owner.username, achievements });
                options.keepalive = true;
            }
            const response = await fetch("/api/achievements", options);
            if (response.status === 401) return null;
            if (!response.ok) throw new Error("Achievement sync unavailable.");
            const data = await response.json();
            const record = data?.username === owner.username && cleanRecord(data.achievements);
            if (!record) throw new Error("Invalid achievement response.");
            return record;
        } finally {
            clearTimeout(timeout);
        }
    }

    function sync(owner = player) {
        if (!owner?.username || owner !== player || owner.sessionExpired) return;
        if (owner.pending) return owner.pending;
        if (owner.remote && covers(owner.remote, owner.record)) return;
        clearTimeout(owner.retry);
        owner.pending = (async () => {
            // Pull once before sending any locally earned badges. A response for a
            // previous account must never merge into the new player's achievements.
            while (owner === player && (!owner.remote || !covers(owner.remote, owner.record))) {
                const sent = owner.remote ? owner.record : undefined;
                const remote = await request(owner, sent);
                if (owner !== player) return;
                if (remote === null) {
                    owner.sessionExpired = true;
                    return;
                }
                if (sent && !covers(remote, sent)) throw new Error("Achievements were not saved.");
                owner.remote = remote;
                publish(remote);
            }
        })().catch(() => {
            if (owner === player && globalThis.navigator?.onLine !== false) {
                owner.retry = setTimeout(() => void sync(owner), 10000);
            }
        }).finally(() => { owner.pending = null; });
        return owner.pending;
    }

    function setAccount(username, history) {
        clearTimeout(player?.retry);
        const profile = username ? "account." + username.toLowerCase() : "guest";
        const key = "sumshift.achievements.v1." + profile;
        player = { username, key, record: read(key), remote: null, pending: null, retry: null, sessionExpired: false };
        let recovered = emptyRecord;
        for (const [saved, puzzle] of history) {
            recovered = mergeRecords(recovered, milestoneProgress(saved, puzzle));
        }
        publish(recovered);
        announcement.textContent = "";
        button.disabled = false;
        render();
        void sync();
    }

    function observe(saved, puzzle, announce = true) {
        if (player && publish(milestoneProgress(saved, puzzle), announce)) void sync();
    }

    button.disabled = true;
    button.addEventListener("click", () => dialog.showModal());
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => button.focus({ preventScroll: true }));
    window.addEventListener("sumshift:language", render);
    window.addEventListener("online", () => void sync());
    window.addEventListener("pagehide", () => void sync());
    window.addEventListener("storage", event => {
        if (player && event.key === player.key && publish(read(player.key))) void sync();
    });
    globalThis.SumshiftAchievements = { setAccount, observe, flush: () => sync() };
})();
