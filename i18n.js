(() => {
    "use strict";

    const languages = ["en", "zh-CN", "es", "fr", "ja"];
    const storageKey = "sumshift.language";
    const messages = Object.assign(Object.create(null),
        globalThis.SumshiftGameMessages, globalThis.SumshiftGuideMessages, globalThis.SumshiftDailyMessages);
    const settingsButton = document.getElementById("settings-button");
    const settingsDialog = document.getElementById("settings-dialog");
    const settingsClose = document.getElementById("settings-close");
    const languageSelect = document.getElementById("settings-language");
    const filePage = location.protocol === "file:";
    const guideLink = filePage ? document.querySelector('a[href="strategies.html"]') : null;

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

    let language = savedLanguage();
    let numberFormatter = new Intl.NumberFormat(language);

    function t(key, values = {}, english = key) {
        const index = languages.indexOf(language) - 1;
        const translated = index < 0 ? english : messages[key]?.[index] ?? english;
        return translated.replace(/\{(\w+)\}/g, (placeholder, name) => values[name] ?? placeholder);
    }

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
        window.dispatchEvent(new CustomEvent("sumshift:language"));
    }

    globalThis.SumshiftI18n = Object.freeze({
        t,
        number: value => numberFormatter.format(value),
    });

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

    window.addEventListener("storage", event => {
        if (event.key === storageKey) {
            setLanguage(languages.includes(event.newValue) ? event.newValue : "en");
        }
    });
})();
