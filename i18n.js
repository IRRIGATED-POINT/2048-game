(() => {
    "use strict";

    // Shared locale and color settings for the game, guide, and Daily page. Some
    // pages only consume these preferences and do not render Settings controls.
    const languages = ["en", "zh-CN", "es", "fr", "ja"];
    const storageKey = "sumshift.language";
    const themeColors = new Map([
        ["forest", "#121b16"],
        ["ocean", "#0b1828"],
        ["sunset", "#201520"],
    ]);
    const themeStorageKey = "sumshift.theme";
    const messages = Object.assign(Object.create(null),
        globalThis.SumshiftGameMessages, globalThis.SumshiftGuideMessages, globalThis.SumshiftDailyMessages);
    const settingsButton = document.getElementById("settings-button");
    const settingsDialog = document.getElementById("settings-dialog");
    const settingsClose = document.getElementById("settings-close");
    const languageSelect = document.getElementById("settings-language");
    const themeSelect = document.getElementById("settings-theme");
    const themeColor = document.querySelector('meta[name="theme-color"]');
    const filePage = location.protocol === "file:";
    const guideLink = filePage ? document.querySelector('a[href="strategies.html"]') : null;

    // File URLs do not reliably share browser storage. The guide link carries
    // the language explicitly for people who open the game straight from disk.
    function savedLanguage() {
        if (filePage) {
            const linkedLanguage = new URLSearchParams(location.search).get("lang");
            if (languages.includes(linkedLanguage)) {
                return linkedLanguage;
            }
        }
        try {
            const language = localStorage.getItem(storageKey);
            return languages.includes(language) ? language : "en";
        } catch {
            return "en";
        }
    }

    function savedTheme() {
        try {
            return localStorage.getItem(themeStorageKey);
        } catch {
            return null;
        }
    }

    // The root attribute selects the CSS palette across all components. Match
    // the browser toolbar's theme metadata to the same validated choice.
    function applyTheme(value) {
        const theme = themeColors.has(value) ? value : "forest";
        document.documentElement.dataset.theme = theme;
        themeColor?.setAttribute("content", themeColors.get(theme));
        if (themeSelect) {
            themeSelect.value = theme;
        }
    }

    let language = savedLanguage();
    let numberFormatter = new Intl.NumberFormat(language);

    // English is the fallback. Catalog arrays begin with the second locale in
    // `languages`, and named placeholders let translations reorder their inputs.
    function t(key, values = {}, english = key) {
        const index = languages.indexOf(language) - 1;
        const translated = index < 0 ? english : messages[key]?.[index] ?? english;
        return translated.replace(/\{(\w+)\}/g, (placeholder, name) => values[name] ?? placeholder);
    }

    // Capture the initial English text before applying translations so switching
    // back to English restores the original text and accessible attributes.
    const attributes = ["aria-label", "content", "title", "placeholder"];
    const bindings = [];
    for (const attribute of [null, ...attributes]) {
        const marker = attribute ? "data-i18n-" + attribute : "data-i18n";
        for (const element of document.querySelectorAll("[" + marker + "]")) {
            bindings.push({
                element,
                attribute,
                key: element.getAttribute(marker),
                english: attribute ? element.getAttribute(attribute) : element.textContent,
            });
        }
    }

    function renderLanguage() {
        document.documentElement.lang = language;
        for (const { element, attribute, key, english } of bindings) {
            const text = t(key, {}, english ?? key);
            if (attribute) {
                element.setAttribute(attribute, text);
            } else {
                element.textContent = text;
            }
        }
        if (languageSelect) {
            languageSelect.value = language;
        }
        if (guideLink) {
            guideLink.href = "strategies.html?lang=" + encodeURIComponent(language);
        }
    }

    function setLanguage(next) {
        if (!languages.includes(next) || next === language) {
            return;
        }
        language = next;
        numberFormatter = new Intl.NumberFormat(language);
        renderLanguage();
        // DOM bindings cover fixed text. Controllers handle changing labels,
        // status messages, and locale-specific numbers after this event.
        window.dispatchEvent(new CustomEvent("sumshift:language"));
    }

    globalThis.SumshiftI18n = Object.freeze({
        t,
        number: value => numberFormatter.format(value),
    });

    applyTheme(savedTheme());
    renderLanguage();

    if (settingsButton && settingsDialog && settingsClose && languageSelect) {
        settingsButton.disabled = false;
        settingsButton.addEventListener("click", () => settingsDialog.showModal());
        settingsClose.addEventListener("click", () => settingsDialog.close());
        languageSelect.addEventListener("change", () => {
            setLanguage(languageSelect.value);
            try {
                localStorage.setItem(storageKey, language);
            } catch {
                // The language still applies until the page closes.
            }
        });
    }

    themeSelect?.addEventListener("change", () => {
        applyTheme(themeSelect.value);
        try {
            localStorage.setItem(themeStorageKey, themeSelect.value);
        } catch {
            // The theme still applies until the page closes.
        }
    });

    // The storage event arrives in other tabs. A source tab applies the choice
    // immediately in its change handler, including when storage is blocked.
    window.addEventListener("storage", event => {
        if (event.key === storageKey) {
            setLanguage(languages.includes(event.newValue) ? event.newValue : "en");
        }
        if (event.key === themeStorageKey || event.key === null) {
            applyTheme(event.key === null ? savedTheme() : event.newValue);
        }
    });
})();
