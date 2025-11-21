/*!
  === Описание функционала ===
  Данный скрипт реализует вспомогательный тег для Яндекс Тег Менеджера (и не только):

  1. Определяет включён ли режим предварительного просмотра (по ?_ytm_preview или cookie).
     → пушит в dataLayer объект { ytm_preview: true/false }.
     → включает логирование в консоль при preview = true.

  2. Генерирует событие { event: "userActive" } один раз, как только пользователь проявит активность
     (клик, скролл, ввод с клавиатуры, фокус окна и т.п.).
     В окружениях без DOM (Node, Worker) можно:
        - автоматически сгенерировать userActive через autoFireMs (delay),
        - или вызвать вручную YTMHelper.markActive("reason").

  3. Считает реальное «видимое» время пользователя на странице:
     → в dataLayer раз в секунду публикуется { event: "time_on_page", time_on_page: N }.
     → учитывается только время при visibility=visible и focus=true.
     → при отсутствии DOM время считается непрерывно.

  4. API для использования:
     - YTMHelper.start({ preview?: boolean, autoFireMs?: number }) — запуск.
     - YTMHelper.stop() — остановка.
     - YTMHelper.markActive("reason") — ручная генерация userActive.
     - YTMHelper.getTime() — получить текущее значение таймера (секунды).
     - YTMHelper.isPreview() — проверить состояние preview.

  5. Отслеживает глубину просмотра страницы:
     → при завершении прокрутки пушит событие { event: "scroll_depth", scroll_percent: N } (целое число процентов 0–100).

  По умолчанию в браузере скрипт запускается автоматически.

  === Использование ===
  - Вставьте этот код в YTM как пользовательский HTML-тег.
  - Настраивайте триггеры в YTM по событиям:
      → "userActive" для отложенной загрузки тегов,
      → "time_on_page" для аналитики времени на странице,
      → "scroll_depth" для аналитики глубины просмотра.
  - Для ручного контроля в JS используйте глобальный объект YTMHelper.

*/

(function (factory) {
    // Определяем глобальный объект (window/self/global)
    var root = (typeof globalThis !== "undefined") ? globalThis :
        (typeof self !== "undefined") ? self :
            (typeof window !== "undefined") ? window :
                (typeof global !== "undefined") ? global : {};

    if (typeof module === "object" && module && typeof module.exports === "object") {
        module.exports = factory(root);
    } else {
        root.YTMHelper = root.YTMHelper || factory(root);
    }
})(function (root) {
    if (root.__YTM_HELPER__) return root.__YTM_HELPER__;

    var hasWindow = typeof root.window !== "undefined";
    var win = hasWindow ? root.window : root;
    var hasDocument = typeof root.document !== "undefined" && root.document;
    var doc = hasDocument ? root.document : null;

    var hasPerfNow = (typeof root.performance === "object" && root.performance && typeof root.performance.now === "function");
    function now() { return hasPerfNow ? root.performance.now() : Date.now(); }

    // --- Инициализация dataLayer ---
    var dl;
    try {
        if (!root.dataLayer || !Array.isArray(root.dataLayer)) root.dataLayer = [];
        dl = root.dataLayer;
    } catch (e) { dl = []; }
    function pushDL(obj) { try { dl.push(obj); } catch (e) { } }

    // --- Логирование только в preview ---
    var hasConsole = typeof root.console !== "undefined" && root.console && typeof root.console.info === "function";
    function log(msg) { if (previewEnabled && hasConsole) { root.console.info("[YTM Preview] " + msg); } }

    // --- Поддержка passive event ---
    var supportsPassive = false;
    try {
        if (hasWindow && win.addEventListener) {
            var opts = {};
            Object.defineProperty(opts, "passive", { get: function () { supportsPassive = true; } });
            win.addEventListener("test-passive", function () { }, opts);
            win.removeEventListener("test-passive", function () { }, opts);
        }
    } catch (e) { }

    // --- AbortController (для снятия слушателей) ---
    var acSupported = (typeof root.AbortController === "function");
    var abortController = null;
    var signal = null;

    function addListener(target, type, handler, wantPassive, withSignal) {
        if (!target || typeof target.addEventListener !== "function") return;
        try {
            if (supportsPassive) {
                var o = {};
                if (wantPassive) o.passive = true;
                if (withSignal && signal) o.signal = signal;
                target.addEventListener(type, handler, o);
            } else {
                target.addEventListener(type, handler, false);
            }
        } catch (e) {
            try { target.addEventListener(type, handler, false); } catch (e2) { }
        }
    }

    // --- Определение режима preview ---
    function detectPreview(cfg) {
        if (cfg && typeof cfg.preview === "boolean") return cfg.preview;

        var q = false, c = false;
        try {
            if (hasWindow && win.location && typeof win.location.search === "string") {
                if (typeof URLSearchParams === "function") {
                    var usp = new URLSearchParams(win.location.search);
                    q = !!usp.has("_ytm_preview");
                } else {
                    q = win.location.search.indexOf("_ytm_preview") !== -1;
                }
            }
        } catch (e) { }

        try {
            if (hasDocument && typeof doc.cookie === "string") {
                var parts = doc.cookie.split(";");
                for (var i = 0; i < parts.length; i++) {
                    var s = (parts[i] || "").replace(/^\s+|\s+$/g, "");
                    if (s.indexOf("_ytm_preview=") === 0) { c = true; break; }
                }
            }
        } catch (e) { }
        return q || c;
    }

    // --- Проверка видимости и фокуса ---
    function visible() {
        return hasDocument && typeof doc.visibilityState === "string" ? (doc.visibilityState === "visible") : true;
    }
    function focused() {
        try { return hasWindow && doc && typeof doc.hasFocus === "function" ? doc.hasFocus() : true; }
        catch (e) { return true; }
    }
    function isVisibleAndFocused() { return visible() && focused(); }

    // --- Состояния ---
    var started = false;
    var previewEnabled = false;
    var userActiveFired = false;

    var accumulatedMs = 0;
    var activeSince = null;
    var intervalId = null;

    // --- Состояние для трекинга скролла ---
    var scrollTimeoutId = null;
    var lastScrollPercent = null;

    // --- Метрика времени ---
    function publishTime() {
        var secs = getTime();
        pushDL({ event: "time_on_page", time_on_page: secs });
        log("time_on_page=" + secs + "s");
    }
    function startTick() {
        if (intervalId) return;
        intervalId = setInterval(publishTime, 1000);
    }
    function stopTick() {
        if (!intervalId) return;
        clearInterval(intervalId);
        intervalId = null;
    }
    function startVisibleSession() {
        if (activeSince !== null) return;
        activeSince = now();
        publishTime();
        startTick();
    }
    function stopVisibleSession() {
        if (activeSince === null) return;
        accumulatedMs += now() - activeSince;
        activeSince = null;
        stopTick();
        publishTime();
    }
    function getTime() {
        var extra = activeSince ? (now() - activeSince) : 0;
        return Math.floor((accumulatedMs + extra) / 1000);
    }

    // --- userActive ---
    function markActive(trigger) {
        if (userActiveFired) return;
        userActiveFired = true;
        log("userActive (trigger: " + (trigger || "programmatic") + ")");
        pushDL({ event: "userActive" });
        if (abortController && typeof abortController.abort === "function") {
            try { abortController.abort(); } catch (e) { }
        }
    }

    // --- Навешивание слушателей активности ---
    function wireActivityListeners() {
        if (!hasWindow && !hasDocument) return;
        if (acSupported) {
            try {
                abortController = new root.AbortController();
                signal = abortController.signal;
            } catch (e) { }
        }
        function onActive(e) { markActive(e && e.type ? e.type : "event"); }
        var winEvents = ["pointerdown", "pointermove", "wheel", "keydown", "scroll", "resize", "focus", "touchstart", "touchmove"];
        for (var i = 0; i < winEvents.length; i++) {
            addListener(win, winEvents[i], onActive, true, true);
        }
        if (hasDocument) {
            addListener(doc, "visibilitychange", function () {
                if (doc.visibilityState === "visible") onActive("visibilitychange");
            }, false, true);
        }
        try { if (doc && typeof doc.hasFocus === "function" && doc.hasFocus()) onActive("hasFocus"); } catch (e) { }
    }

    // --- Отслеживание прокрутки страницы ---
    function getScrollPercent() {
        if (!hasWindow || !hasDocument || !doc.documentElement) return null;

        var docEl = doc.documentElement;
        var body = doc.body || {};

        var scrollTop = win.pageYOffset || docEl.scrollTop || body.scrollTop || 0;
        var viewportHeight = win.innerHeight || docEl.clientHeight || body.clientHeight || 0;

        var scrollHeight = Math.max(
            docEl.scrollHeight || 0,
            body.scrollHeight || 0,
            docEl.offsetHeight || 0,
            body.offsetHeight || 0,
            docEl.clientHeight || 0,
            body.clientHeight || 0
        );

        if (!scrollHeight) return null;

        var viewed = scrollTop + viewportHeight;
        var percent = (viewed / scrollHeight) * 100;

        if (percent < 0) percent = 0;
        if (percent > 100) percent = 100;

        return Math.round(percent);
    }

    function onScrollEnd() {
        scrollTimeoutId = null;

        var p = getScrollPercent();
        if (p === null || !isFinite(p)) return;

        if (lastScrollPercent === p) return;
        lastScrollPercent = p;

        pushDL({ event: "scroll_depth", scroll_percent: p });
        log("scroll_depth=" + p + "%");
    }

    function handleScrollEvent() {
        if (scrollTimeoutId) {
            clearTimeout(scrollTimeoutId);
        }
        scrollTimeoutId = setTimeout(onScrollEnd, 200); // «окончание скролла» по таймауту
    }

    function wireScrollTracking() {
        if (!hasWindow || !hasDocument) return;
        addListener(win, "scroll", handleScrollEvent, true, false);
    }

    // --- Навешивание слушателей видимости ---
    function wireVisibility() {
        function update() { if (isVisibleAndFocused()) startVisibleSession(); else stopVisibleSession(); }
        addListener(win, "focus", update, false, false);
        addListener(win, "blur", update, false, false);
        addListener(win, "pageshow", update, false, false);
        addListener(win, "pagehide", function () { stopVisibleSession(); }, false, false);
        addListener(win, "beforeunload", function () { stopVisibleSession(); }, false, false);
        if (hasDocument) addListener(doc, "visibilitychange", update, false, false);
        if (isVisibleAndFocused()) startVisibleSession();
    }

    // --- Запуск ---
    function start(config) {
        if (started) return api;
        started = true;
        config = config || {};
        previewEnabled = detectPreview(config);
        pushDL({ ytm_preview: previewEnabled });
        if (previewEnabled) log("Debug mode is ON");
        pushDL({ event: "time_on_page", time_on_page: 0 });
        wireActivityListeners();
        if (!hasWindow && !hasDocument) {
            var ms = (config.hasOwnProperty("autoFireMs") && isFinite(config.autoFireMs)) ? Math.max(0, config.autoFireMs) : 0;
            setTimeout(function () { markActive("autoFire"); }, ms);
            startVisibleSession();
        } else {
            wireVisibility();
            wireScrollTracking();
        }
        return api;
    }

    // --- Остановка ---
    function stop() {
        if (!started) return;
        stopVisibleSession();
        if (abortController && typeof abortController.abort === "function") {
            try { abortController.abort(); } catch (e) { }
        }
        started = false;
    }

    // --- API ---
    var api = {
        start: start,
        stop: stop,
        markActive: markActive,
        getTime: getTime,
        isPreview: function () { return previewEnabled; }
    };

    root.__YTM_HELPER__ = api;
    return api;
});

// Авто-старт в браузере / YTM
try {
    if (typeof YTMHelper !== "undefined" && YTMHelper && typeof YTMHelper.start === "function") {
        YTMHelper.start();
    }
} catch (e) { }
