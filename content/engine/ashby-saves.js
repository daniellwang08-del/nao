// Ashby answer saves, made reliable.
//
// Ashby keeps the application on its server: every answer is saved as its field loses focus
// (POST .../non-user-graphql?op=ApiSetFormValue), and the final submit sends no answers at all, only the
// form id. Ashby rate-limits those saves per IP (HTTP 429) and its page ignores a failed save: the answer
// stays on screen, the server never has it, and submit fails ("We couldn't submit your application").
// A fill commits each field several ways (React onBlur, a real blur, focusout), and Ashby saves on each, so
// one fill sent ~3 saves per field in under two seconds; three auto-apply fills at once got most saves 429'd.
//
// This wraps the page's fetch for those saves only (MAIN world, loaded before page-bridge.js):
//  - a save identical to the field's latest save (pending or done) is answered from it, not sent again;
//  - saves leave one at a time, GAP_MS apart (a person filling fields never bursts);
//  - a 429 / 5xx / network failure is retried with backoff (Retry-After when given) until it lands, unless a
//    newer value for the same field replaced it. While it retries, Ashby's own "We're updating your
//    application" guard keeps Submit from going out with the answer missing;
//  - the outcome is published on <html data-af-ashby-saves> for the content script (pending, failed paths).
// Any other request passes straight through.
(() => {
  if (globalThis.__NAO_ashbySaves) return;

  const SAVE_RE = /\/non-user-graphql\?op=ApiSetFormValue(?:&|$)/;
  const GAP_MS = 150;
  const MAX_TRIES = 7;
  const BASE_DELAY_MS = 1000;
  const MAX_DELAY_MS = 15000;

  function retryable(res) {
    return !res || res.status === 429 || res.status >= 500;
  }

  function retryDelay(res, attempt, baseDelayMs) {
    let ms = 0;
    try {
      const h = res && res.headers && res.headers.get && res.headers.get("retry-after");
      if (h) ms = /^\d+(\.\d+)?$/.test(h.trim()) ? Number(h) * 1000 : Math.max(0, Date.parse(h) - Date.now());
    } catch {}
    if (!(ms > 0)) ms = baseDelayMs * 2 ** (attempt - 1);
    return Math.min(MAX_DELAY_MS, ms);
  }

  function parseSave(init) {
    try {
      if (!init || typeof init.body !== "string") return null;
      const body = JSON.parse(init.body);
      const v = body && body.variables;
      if (!v || typeof v.path !== "string") return null;
      return { key: `${v.formRenderIdentifier || ""}|${v.path}`, path: v.path, sig: JSON.stringify(v.value === undefined ? null : v.value) };
    } catch {
      return null;
    }
  }

  function createGuard({
    fetchImpl,
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    gapMs = GAP_MS,
    maxTries = MAX_TRIES,
    baseDelayMs = BASE_DELAY_MS,
    onChange = () => {},
  }) {
    const latest = new Map(); // form|path -> { sig, path, status: "pending" | "ok" | "failed", promise }
    const stats = { sent: 0, deduped: 0, retried: 0, rateLimited: 0 };
    // path -> whether Ashby's server holds a value, from the latest save response (each carries the whole form).
    const stored = new Map();

    async function readStored(res) {
      try {
        const j = await res.clone().json();
        const form = j && j.data && (j.data.setFormValue || j.data.setFormValueToFile);
        for (const sec of (form && form.sections) || []) {
          for (const fe of sec.fieldEntries || []) {
            const path = fe && fe.field && fe.field.path;
            if (!path) continue;
            const fv = fe.fieldValue;
            const v = fv == null ? null : fv.value !== undefined ? fv.value : fv.filename !== undefined ? fv.filename : fv;
            stored.set(path, !(v == null || v === "" || (Array.isArray(v) && !v.length)));
          }
        }
      } catch {}
    }
    let slots = Promise.resolve();
    let lastStart = -Infinity;

    // Spaces the START of each send by gapMs; sends still overlap once started.
    function slot() {
      const mine = slots.then(async () => {
        const wait = lastStart + gapMs - now();
        if (wait > 0) await sleep(wait);
        lastStart = now();
      });
      slots = mine.catch(() => {});
      return mine;
    }

    async function send(entry, key, input, init) {
      let res = null;
      let error = null;
      for (let attempt = 1; attempt <= maxTries; attempt++) {
        // A newer answer for this field replaced this one: it carries the field now.
        if (attempt > 1 && latest.get(key) !== entry) break;
        await slot();
        stats.sent += 1;
        try {
          res = await fetchImpl(input, init);
          error = null;
        } catch (err) {
          res = null;
          error = err;
        }
        if (!retryable(res)) break;
        if (res && res.status === 429) stats.rateLimited += 1;
        if (attempt === maxTries) break;
        stats.retried += 1;
        await sleep(retryDelay(res, attempt, baseDelayMs));
      }
      if (res && res.ok) await readStored(res);
      if (latest.get(key) === entry) {
        entry.status = res && res.ok ? "ok" : "failed";
      }
      onChange();
      if (res) return res;
      throw error || new TypeError("Failed to fetch");
    }

    async function handle(input, init) {
      const save = parseSave(init);
      if (!save) return fetchImpl(input, init);
      const cur = latest.get(save.key);
      if (cur && cur.sig === save.sig && cur.status !== "failed") {
        stats.deduped += 1;
        return (await cur.promise).clone();
      }
      const entry = { sig: save.sig, path: save.path, status: "pending", promise: null, input, init };
      latest.set(save.key, entry);
      onChange();
      entry.promise = send(entry, save.key, input, init);
      // Callers each get their own copy; the original body is never read, so it can be cloned again later.
      return (await entry.promise).clone();
    }

    // Send every failed save again (the fill's last check, after Ashby's rate limit has had time to reset).
    function retryFailed() {
      let n = 0;
      for (const [key, e] of latest) {
        if (e.status !== "failed") continue;
        e.status = "pending";
        e.promise = send(e, key, e.input, e.init).catch(() => null);
        n += 1;
      }
      if (n) onChange();
      return n;
    }

    function state() {
      let pending = 0;
      let ok = 0;
      const failed = [];
      for (const e of latest.values()) {
        if (e.status === "pending") pending += 1;
        else if (e.status === "ok") ok += 1;
        else failed.push(e.path);
      }
      const emptyOnServer = [...stored].filter(([, has]) => !has).map(([path]) => path);
      return { pending, ok, failed, emptyOnServer, ...stats };
    }

    return { handle, state, retryFailed };
  }

  globalThis.__NAO_ashbySaves = { createGuard, SAVE_RE };

  // Install on Ashby pages (jobs.ashbyhq.com, or a career site embedding the Ashby form).
  try {
    if (typeof window === "undefined" || typeof window.fetch !== "function" || window.__NAO_ashbySaveGuard) return;
    const isAshby =
      /(^|\.)ashbyhq\.com$/i.test(location.hostname) ||
      !!document.querySelector(".ashby-application-form-container, .ashby-job-posting-brief");
    if (!isAshby) return;
    const nativeFetch = window.fetch.bind(window);
    const publish = () => {
      try {
        document.documentElement.setAttribute("data-af-ashby-saves", JSON.stringify(guard.state()));
      } catch {}
    };
    const guard = createGuard({ fetchImpl: nativeFetch, onChange: publish });
    window.__NAO_ashbySaveGuard = guard;
    window.fetch = function (input, init) {
      const url = typeof input === "string" ? input : input && typeof input.url === "string" ? input.url : String(input || "");
      if (typeof input === "string" && SAVE_RE.test(url)) return guard.handle(input, init);
      return nativeFetch(input, init);
    };
    // The content script (isolated world) asks for a retry with this event.
    document.addEventListener("__af_ashby_retry_saves", () => {
      guard.retryFailed();
    });
    publish();
  } catch {}
})();
