(() => {
    "use strict";

    // The account dialog manages browser interaction with the local server's session API.
    // The server owns credential checks and session cookies. SumshiftProgress uses the
    // returned username to select the correct save and manage synchronization.
    const accountButton = document.getElementById("account-button");
    const dialog = document.getElementById("account-dialog");
    const title = document.getElementById("account-title");
    const close = document.getElementById("account-close");
    const checking = document.getElementById("account-checking");
    const unavailable = document.getElementById("account-unavailable");
    const form = document.getElementById("account-form");
    const username = document.getElementById("account-username");
    const password = document.getElementById("account-password");
    const usernameHint = document.getElementById("account-username-hint");
    const passwordHint = document.getElementById("account-password-hint");
    const submit = document.getElementById("account-submit");
    const signedIn = document.getElementById("account-signed-in");
    const accountName = document.getElementById("account-name");
    const signOut = document.getElementById("account-sign-out");
    const error = document.getElementById("account-error");
    const modeSwitch = document.getElementById("account-switch");
    const switchLabel = document.getElementById("account-switch-label");
    const switchButton = document.getElementById("account-switch-button");
    const announcement = document.getElementById("account-announcement");
    const progress = globalThis.SumshiftProgress;
    const t = (message, values = {}) => globalThis.SumshiftI18n?.t(message, values) ??
        message.replace(/\{(\w+)\}/g, (placeholder, name) => values[name] ?? placeholder);

    const usernamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{2,23}$/;
    // Opening index.html directly still supports guest play. Only a served copy has
    // an origin that can answer account requests.
    const canUseServer = location.protocol === "http:" || location.protocol === "https:";
    // Readiness describes whether the session lookup worked. A ready session can
    // represent either a guest or a signed-in player, depending on user.
    let readiness = canUseServer ? "checking" : "unavailable";
    let user = null;
    let registering = false;
    let busy = false;
    let errorMessage = "";
    // Keep startup restoration quiet. Null records an explicit sign-out to announce.
    let lastSignedIn;

    // Project the session and form state into one dialog. Registration also switches
    // password-manager hints and associates the extra instructions with their inputs.
    function render() {
        const ready = readiness === "ready";
        const showForm = ready && !user;
        const label = t(registering ? "Create account" : "Sign in");

        accountButton.textContent = user ? user.username : t("Sign in");
        accountButton.setAttribute("aria-label", user
            ? t("Account for {username}", { username: user.username })
            : t("Sign in or create an account"));
        title.textContent = showForm ? label : t(user ? "Your account" : "Accounts");
        checking.hidden = readiness !== "checking";
        unavailable.hidden = readiness !== "unavailable";
        signedIn.hidden = !ready || !user;
        accountName.textContent = user ? user.username : "";
        form.hidden = !showForm;
        modeSwitch.hidden = !showForm;
        usernameHint.hidden = !registering;
        passwordHint.hidden = !registering;
        password.setAttribute("autocomplete", registering ? "new-password" : "current-password");
        if (registering) {
            username.setAttribute("aria-describedby", usernameHint.id);
            password.setAttribute("aria-describedby", passwordHint.id);
        } else {
            username.removeAttribute("aria-describedby");
            password.removeAttribute("aria-describedby");
        }
        switchLabel.textContent = t(registering ? "Have an account?" : "New to Sumshift?");
        switchButton.textContent = t(registering ? "Sign in" : "Create an account");
        submit.textContent = busy ? t("Please wait…") : label;
        signOut.textContent = t(busy ? "Signing out…" : "Sign out");
        submit.disabled = signOut.disabled = switchButton.disabled = busy;
    }

    function renderError() {
        error.textContent = errorMessage ? t(errorMessage) : "";
    }

    function showError(message = "", field) {
        username.removeAttribute("aria-invalid");
        password.removeAttribute("aria-invalid");
        errorMessage = message;
        renderError();
        if (field) {
            // Field-specific validation identifies the invalid input and moves focus
            // to it. Server errors without a field leave focus in place.
            field.setAttribute("aria-invalid", "true");
            field.focus();
        }
    }

    function renderAnnouncement() {
        if (lastSignedIn !== undefined) {
            announcement.textContent = lastSignedIn
                ? t("Signed in as {username}.", { username: lastSignedIn })
                : t("Signed out.");
        }
    }

    function focusDialog() {
        // While the session is unknown, Close is the only stable action to focus.
        const target = readiness !== "ready" ? close : user ? signOut : username;
        target.focus({ preventScroll: true });
    }

    async function request(path, payload) {
        // Fetch sends the same-origin session cookie automatically. A redirect is
        // treated as a failed API request so a page cannot be mistaken for JSON.
        const options = {
            credentials: "same-origin",
            cache: "no-store",
            redirect: "error",
            signal: globalThis.AbortSignal?.timeout?.(5000),
        };
        if (payload !== undefined) {
            options.method = "POST";
            options.headers = { "Content-Type": "application/json" };
            options.body = JSON.stringify(payload);
        }
        const response = await fetch(path, options);
        const body = await response.json();
        if (!response.ok) {
            return { error: typeof body?.error === "string" ? body.error : "The account request failed." };
        }
        // A successful call identifies a player by username or returns an explicit
        // null user for the guest session.
        if (body?.user !== null && typeof body?.user?.username !== "string") {
            throw new Error("Invalid session response.");
        }
        return { user: body.user };
    }

    async function restoreSession() {
        readiness = "checking";
        render();
        try {
            const session = await request("/api/session");
            if (session.error) {
                throw new Error("Could not check the session.");
            }
            user = session.user;
            readiness = "ready";
        } catch {
            readiness = "unavailable";
        }
        // Authentication selects a save context. Progress owns the fetch and unlocks
        // the board once the corresponding round has been restored.
        void progress.setAccount(user?.username ?? null);
        render();
        if (dialog.open) {
            focusDialog();
        }
    }

    async function submitAccount(path, payload) {
        busy = true;
        showError();
        render();
        try {
            if (path === "/api/logout") {
                // Give the current save a chance to finish while the cookie is valid.
                // An interrupted write remains in the browser's account cache.
                await progress.flush();
            }
            const result = await request(path, payload);
            if (result.error) {
                showError(result.error);
                return;
            }
            user = result.user;
            void progress.setAccount(user?.username ?? null);
            form.reset();
            lastSignedIn = user?.username ?? null;
            renderAnnouncement();
            if (dialog.open) {
                dialog.close();
            }
        } catch {
            showError("Could not reach the account server. Try again.");
        } finally {
            busy = false;
            render();
        }
    }

    accountButton.addEventListener("click", () => {
        registering = false;
        showError();
        render();
        dialog.showModal();
        focusDialog();
        if (canUseServer && readiness === "unavailable") {
            restoreSession();
        }
    });

    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
        // The native dialog also closes on Escape, so clear the password here to
        // cover both dismissal paths and successful account actions.
        password.value = "";
        showError();
    });

    switchButton.addEventListener("click", () => {
        registering = !registering;
        password.value = "";
        showError();
        render();
        focusDialog();
    });

    form.addEventListener("input", () => showError());
    form.addEventListener("submit", event => {
        event.preventDefault();
        if (busy || readiness !== "ready" || user) {
            return;
        }
        const name = username.value.trim();
        if (!usernamePattern.test(name)) {
            showError("Use 3–24 letters, numbers, hyphens, or underscores. Start with a letter or number.", username);
            return;
        }
        // Count Unicode code points so the browser and Python agree on length.
        const length = Array.from(password.value).length;
        if (length === 0) {
            showError("Enter your password.", password);
            return;
        }
        if (length > 128 || (registering && length < 15)) {
            showError(registering ? "Use a password with 15–128 characters." : "Use 128 characters or fewer.", password);
            return;
        }
        submitAccount(registering ? "/api/register" : "/api/login", { username: name, password: password.value });
    });

    signOut.addEventListener("click", () => {
        if (!busy && user) {
            submitAccount("/api/logout", {});
        }
    });

    window.addEventListener("sumshift:language", () => {
        // Render existing state in the new language without resubmitting or clearing the form.
        render();
        renderError();
        renderAnnouncement();
    });

    if (canUseServer) {
        restoreSession();
    } else {
        void progress.setAccount(null);
        render();
    }
})();
