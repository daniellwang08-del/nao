// Workday: deterministic multi-step engine driven from the panel. The panel owns
// the loop because only it can focus the tab (to flush deferred page commits)
// and run the LLM recovery round trip between steps.

import * as api from "../../api.js";
import * as storage from "../../storage.js";
import { handleApplicationSubmitted } from "../actions/job.js";
import { toast } from "../toast.js";
import { emptyAutofill, setAutofill, setState, state } from "../state.js";
import { autofillChunked } from "./form.js";
import { wdStepLabel } from "./labels.js";
import {
  buildPreferences,
  debugLog,
  delay,
  downloadApplicationResume,
  focusGate,
  portalPasswordForNewAccount,
  getAutofillProfile,
  submitAllowed,
  tabBroadcast,
  tabSend,
} from "./shared.js";

// Resolves the auto-advance loop's per-step wait when the page reports WD_DONE.
let wdStepWaiter = null;
// Monotonic seq for WD_RUN / WD_ABORT so Stop invalidates in-flight work.
let wdRunSeq = 0;

// The Workday engine asks us to resolve option values it cannot decide locally
// (e.g. map the candidate's profile degree to the dropdown's exact options). We
// reuse the LLM autofill endpoint (profile + job aware, option-snapped) and send
// the chosen option(s) back to the page, keyed by the control id. Always replies
// (even with {}) so the engine's await never hangs.
async function handleWorkdayResolve(msg) {
  const af = state.autofill;
  const job = state.job;
  const tabId = af && af.tabId;
  const reply = (values) => {
    if (tabId == null) return;
    try {
      chrome.tabs
        .sendMessage(tabId, { type: "WD_RESOLVE_RESULT", requestId: msg.requestId, values: values || {} })
        .catch(() => {});
    } catch {
      /* tab may be gone */
    }
  };
  // Backend AutofillControlIn.label / AutofillFieldIn.label max_length=600
  // (app/api/assistant_routes.py). Stuffing portal option keys into the label
  // (race/ethnicity, long Acknowledgment) caused string_too_long and empty
  // WD_RESOLVE replies, fields never filled, auto-advance then Save'd blank.
  const CONTROL_LABEL_MAX = 600;
  const clip = (s, n) => {
    const t = String(s || "")
      .replace(/\s+/g, " ")
      .trim();
    if (t.length <= n) return t;
    return t.slice(0, Math.max(0, n - 1)) + "…";
  };
  const buildControlLabel = (rawLabel, want, hasOptions) => {
    // Options + data-values live in portal HTML / options[]; keep label short.
    const suffix = hasOptions
      ? " [Reply with option data-value OR exact option text from the list/HTML]"
      : "";
    const wantPart = want ? ` (candidate: ${clip(want, 80)})` : "";
    const budget = CONTROL_LABEL_MAX - suffix.length - wantPart.length;
    const head = clip(rawLabel || "Field", Math.max(40, budget));
    return clip(head + wantPart + suffix, CONTROL_LABEL_MAX);
  };
  try {
    const items = Array.isArray(msg.items) ? msg.items : [];
    if (!job || !job.job_id || !items.length) {
      debugLog("[workday] WD_RESOLVE skipped:", {
        hasJob: !!job,
        jobId: job && job.job_id,
        itemCount: items.length,
      });
      return reply({});
    }
    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();

    // Build DOM-with-options html (same contract as Greenhouse extractRegionDom):
    // <ul data-af-options-for="cid"><li id data-value>text</li>…
    // Full question text + option ids/values go HERE (html max 200000), not in label.
    const htmlParts = [];
    const controls = items.map((it) => {
      const portalOptions = Array.isArray(it.portalOptions) ? it.portalOptions : [];
      // Country Phone Code ~249 rows; How Did You Hear can be 50–100+ leaves.
      // Keep headroom so the full harvested list reaches the model.
      const isPhoneCc = /country phone code/i.test(it.label || "");
      const isSource =
        !!(it.isSource || it.sourceHierarchical) ||
        /how did you hear|how.*hear about/i.test(it.label || "") ||
        /^source$/i.test(String(it.key || ""));
      const isSkills =
        !!it.isSkills ||
        /type to add skills|add skills|^skills$/i.test(it.label || "") ||
        /^skills$/i.test(String(it.key || ""));
      const optCap = isPhoneCc || isSource ? 280 : 120;
      const rawOptions = Array.isArray(it.options)
        ? it.options
        : portalOptions.map((o) => o.text).filter(Boolean);
      const optionTexts = rawOptions.map((t) => clip(t, 500)).slice(0, optCap);
      // Prefer full portal list in HTML (source of truth for the model).
      const portalForHtml =
        portalOptions.length > optCap ? portalOptions.slice(0, optCap) : portalOptions;
      let portalHtml = it.portalHtml || "";
      if (!portalHtml && portalForHtml.length) {
        const lis = portalForHtml
          .map((o) => {
            const id = String(o.id || o.value || "").replace(/"/g, "");
            const val = String(o.value || o.id || "").replace(/"/g, "");
            const text = String(o.text || "")
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;");
            return `<li id="${id}" data-value="${val}" data-af-option-id="${id}" data-af-option-value="${val}">${text}</li>`;
          })
          .join("");
        portalHtml = `<div data-af-wd-field><label>${String(it.label || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")}</label><ul data-af-options-for="${it.cid}">${lis}</ul></div>`;
      } else if (portalHtml && it.label && !/<label[\s>]/i.test(portalHtml)) {
        // Ensure the full (uncapped) question is available in HTML for the model.
        const esc = String(it.label || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;");
        portalHtml = `<div data-af-wd-field><label>${esc}</label>${portalHtml}</div>`;
      }
      if (portalHtml) htmlParts.push(portalHtml);
      const label = buildControlLabel(it.label, it.want, optionTexts.length > 0 || portalOptions.length > 0);
      if (label.length > CONTROL_LABEL_MAX) {
        console.warn("[workday] WD_RESOLVE label still over cap after clip", label.length, it.cid);
      }
      try {
        debugLog("[workday] WD_RESOLVE → LLM control", {
          cid: it.cid,
          key: it.key || null,
          isSource: !!isSource,
          want: it.want || null,
          optionsSent: optionTexts.length,
          optionsHarvested: rawOptions.length,
          portalSent: portalForHtml.length,
          truncated: rawOptions.length > optionTexts.length || portalOptions.length > portalForHtml.length,
          optionSample: optionTexts.slice(0, 8),
          labelHead: String(label || "").slice(0, 100),
        });
      } catch {}
      return {
        cid: String(it.cid).slice(0, 256),
        kind: String(it.kind || "select").slice(0, 30),
        label,
        // Pass through the real required flag. Optional fields must still be
        // answered by the shared autofill prompt when answerable.
        required: !!it.required,
        // Skills typeahead: multi=true so the model returns option_values[].
        multi: !!isSkills,
        options: optionTexts,
      };
    });

    const resp = await autofillChunked(
      job.job_id,
      [
        {
          handle: 0,
          label: clip("Workday fields", CONTROL_LABEL_MAX),
          html: htmlParts.join("\n").slice(0, 180000),
          controls,
        },
      ],
      buildPreferences(),
    );
    const isPhoneCcItem = (src, label) =>
      /country phone code/i.test((src && src.label) || "") || /country phone code/i.test(label || "");
    const isPhoneNumItem = (src, label) => {
      const L = `${(src && src.label) || ""} ${label || ""}`;
      return /phone number/i.test(L) && !/country phone code/i.test(L);
    };
    const nationalPhoneDigits = (phone, countryCode) => {
      let d = String(phone || "").replace(/\D/g, "");
      if (!d) return "";
      const cc = String(countryCode == null ? "" : countryCode).replace(/\D/g, "");
      const looksUs =
        cc === "1" ||
        (!cc && (d.length === 10 || (d.length === 11 && d.charAt(0) === "1")));
      if (looksUs) {
        if (d.length === 11 && d.charAt(0) === "1") return d.slice(1);
        if (d.length > 10) return d.slice(-10);
        return d;
      }
      return d;
    };

    const values = {};
    const rawByCid = {};
    for (const f of (resp && resp.results) || []) {
      for (const c of f.controls || []) {
        rawByCid[c.cid] = {
          value: c.value || null,
          option: c.option || null,
          needs_user: !!c.needs_user,
          reason: c.reason || null,
        };
        if (c.needs_user) continue;
        const src = items.find((it) => String(it.cid) === String(c.cid));
        const isSkillsCtrl =
          !!(src && src.isSkills) ||
          /type to add skills|add skills|^skills$/i.test((src && src.label) || "") ||
          /type to add skills|add skills|^skills$/i.test(c.label || "") ||
          /^skills$/i.test(String((src && src.key) || ""));

        // Skills: prefer option_values[] (multi typeahead, no harvested list).
        // Cap at 10, job needs a focused set, not the full profile dump (Fiserv AA).
        if (isSkillsCtrl) {
          const fromArr = Array.isArray(c.option_values)
            ? c.option_values.map((x) => String(x || "").trim()).filter(Boolean)
            : [];
          let tokens = fromArr;
          if (!tokens.length) {
            const blob = c.option || c.value || "";
            tokens = String(blob)
              .split(/[,;\n|/]+/)
              .map((x) => x.trim())
              .filter(Boolean);
          }
          if (tokens.length) values[c.cid] = tokens.slice(0, 10);
          continue;
        }

        let v = c.option || c.value;
        if (!c.cid || !v) continue;
        const portalOptions = (src && src.portalOptions) || [];
        const opts = src && Array.isArray(src.options) ? src.options : portalOptions.map((o) => o.text);
        const phoneCc = isPhoneCcItem(src, c.label);
        const phoneNum = isPhoneNumItem(src, c.label);

        // Phone Number: format cleanup only (10 national digits).
        if (phoneNum) {
          const digits = nationalPhoneDigits(v);
          if (digits) values[c.cid] = digits;
          continue;
        }

        const want = norm(v);
        // Bare "+1"/"1" is not an exact option, do not soft-snap to Anguilla.
        if (phoneCc && (want === "1" || want === "+1")) {
          debugLog("[workday] WD_RESOLVE phone CC not exact option", c.cid, v);
          continue;
        }

        // Exact portal id / data-value / text. Prefer visible TEXT for non-phone
        // so page-side snapToHarvestedOption matches option labels (LinkedIn).
        if (portalOptions.length) {
          const byVal = portalOptions.find((o) => norm(o.value) === want || norm(o.id) === want);
          if (byVal) {
            values[c.cid] = phoneCc
              ? byVal.value || byVal.id || byVal.text
              : byVal.text || byVal.value || byVal.id;
            continue;
          }
          const byText = portalOptions.find((o) => norm(o.text) === want);
          if (byText) {
            values[c.cid] = phoneCc
              ? byText.value || byText.id || byText.text
              : byText.text || byText.value || byText.id;
            continue;
          }
          if (phoneCc) {
            debugLog("[workday] WD_RESOLVE phone CC no exact match", c.cid, v);
            continue;
          }
          const related = portalOptions.filter((o) => {
            const t = norm(o.text);
            return t.includes(want) || want.includes(t);
          });
          const schoolish =
            /school|university|college/i.test((src && src.key) || "") ||
            /school|university|college/i.test((src && src.label) || "") ||
            /school|university|college/i.test(c.label || "");
          if (related.length === 1) {
            values[c.cid] = related[0].text || related[0].value || related[0].id;
            continue;
          }
          if (related.length > 1) {
            // Several campuses share the university name. Do not pick the
            // shortest (Bothell for "University of Washington"). Prefer a
            // flagship/Seattle row; otherwise leave it for the page picker.
            const flag =
              related.find((o) => /\bseattle\b/i.test(o.text || "") && /washington/i.test(want)) ||
              related.find((o) => /\b(main|flagship)\s+campus\b/i.test(o.text || ""));
            if (flag) {
              values[c.cid] = flag.text || flag.value || flag.id;
              continue;
            }
            if (schoolish) {
              debugLog("[workday] WD_RESOLVE school ambiguous", c.cid, v, related.map((o) => o.text));
              continue;
            }
            const soft = related.slice().sort((a, b) => String(a.text || "").length - String(b.text || "").length)[0];
            values[c.cid] = soft.text || soft.value || soft.id;
            continue;
          }
        }

        if (opts.length) {
          const exact = opts.find((o) => norm(o) === want);
          if (exact) {
            values[c.cid] = exact;
            continue;
          }
          if (phoneCc) {
            debugLog("[workday] WD_RESOLVE phone CC not in options", c.cid, v);
            continue;
          }
          const contains = opts.filter((o) => {
            const t = norm(o);
            return t.includes(want) || want.includes(t);
          });
          if (contains.length === 1) {
            values[c.cid] = contains[0];
            continue;
          }
          if (contains.length > 1) {
            const schoolish =
              /school|university|college/i.test((src && src.key) || "") ||
              /school|university|college/i.test((src && src.label) || "") ||
              /school|university|college/i.test(c.label || "");
            const flag =
              contains.find((o) => /\bseattle\b/i.test(o) && /washington/i.test(want)) ||
              contains.find((o) => /\b(main|flagship)\s+campus\b/i.test(o));
            if (flag) {
              values[c.cid] = flag;
              continue;
            }
            if (schoolish) {
              debugLog("[workday] WD_RESOLVE school ambiguous", c.cid, v, contains.slice(0, 6));
              continue;
            }
            values[c.cid] = contains.slice().sort((a, b) => a.length - b.length)[0];
            continue;
          }
          debugLog("[workday] WD_RESOLVE answer not in options", c.cid, v, opts.slice(0, 6));
          continue;
        }
        values[c.cid] = v;
      }
    }
    try {
      debugLog("[workday] WD_RESOLVE ← LLM raw controls", rawByCid);
      debugLog(
        "[workday] WD_RESOLVE answered",
        Object.keys(values).length,
        "/",
        items.length,
        "controls",
        values
      );
    } catch {}
    try {
      aaLog("WD_RESOLVE answered", { answered: Object.keys(values).length, total: items.length });
    } catch {}
    reply(values);
  } catch (err) {
    console.warn("[workday] WD_RESOLVE failed:", (err && err.message) || err);
    try {
      aaLog("WD_RESOLVE FAILED", { error: String((err && err.message) || err).slice(0, 400) });
    } catch {}
    reply({});
  }
}

// ── Before the application ─────────────────────────────────────────────────
// Workday job links open the posting. Reaching the form takes Apply → Apply
// Manually → Create Account (or Sign In when the tenant already has one). Every
// step reloads the page, so this loop re-injects and asks the page for one
// action at a time. One generated password serves every Workday tenant, so the
// candidate can sign in anywhere with the same login.
const WD_GATE_ROUNDS = 18;
const WD_CREDENTIAL_HOST = "myworkdayjobs.com";

async function workdayCredentials(email) {
  const userId = state.user && state.user.user_id;
  let creds = null;
  try {
    creds = await storage.getAtsCredential(userId, WD_CREDENTIAL_HOST);
  } catch {
    creds = null;
  }
  if (!creds) {
    creds = { login: email, password: await portalPasswordForNewAccount() };
    try {
      await storage.saveAtsCredential(userId, WD_CREDENTIAL_HOST, creds);
    } catch {
      /* the password is still shown in the panel */
    }
  }
  return { email: email || creds.login, password: creds.password };
}

async function waitTabSettled(tabId, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (tab.status === "complete") return true;
    await delay(400);
  }
  return true;
}

/** Run the gate for a fill; false (with the panel already updated) when the form was not reached. */
async function passWorkdayGate(tabId, engine, profile) {
  const email = (profile && profile.contact && profile.contact.email) || (profile && profile.email) || "";
  const gate = await reachWorkdayForm(tabId, engine, email);
  setAutofill({ loopStatus: null });
  if (gate.ok) return true;
  setAutofill({ running: false, done: true, error: gate.stopped ? null : gate.message });
  return false;
}

// Emails take a while to arrive: the inbox is checked this long after the request, then once more after the same
// wait. Still nothing: the candidate finishes the step.
const WD_INBOX_CHECK_MS = 30_000;
const WD_INBOX_CHECKS = 2;

/** Wait in small steps so Stop takes effect at once. */
async function waitUnlessStopped(ms, stopped) {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopped()) await delay(Math.min(1000, end - Date.now()));
}

/**
 * The emailed link for this job's Workday site: the account activation link (kind "verify") or the password reset
 * link (kind "reset"). Checks the connected inbox 30 s after the request and again 30 s later.
 * Returns { url, forThisJob } or { message }.
 */
async function waitInboxLink(jobUrl, since, stopped, kind = "verify") {
  let host = "";
  let jobPath = "";
  try {
    const u = new URL(jobUrl || "");
    host = u.hostname;
    jobPath = u.pathname;
  } catch {
    /* no job URL */
  }
  const manual =
    kind === "reset"
      ? "Workday sent a password reset email. Open the link in it, set your password, sign in, then press Fill again."
      : "Workday sent a verification email. Open the link in it, sign in on this page, then press Fill again.";
  if (!host) return { message: manual };
  for (let check = 1; check <= WD_INBOX_CHECKS; check++) {
    setAutofill({
      loopStatus: `Waiting for Workday's ${kind === "reset" ? "password reset" : "verification"} email (check ${check} of ${WD_INBOX_CHECKS} in 30 s)…`,
    });
    await waitUnlessStopped(WD_INBOX_CHECK_MS, stopped);
    if (stopped()) return { message: manual };
    const res = await api.getVerificationLink({ since, host, kind, job: jobPath }).catch(() => null);
    if (res && res.connected === false) return { message: `${manual} (Connect your inbox in NAO and it will do this for you.)` };
    if (res && res.link) return { url: res.link, forThisJob: res.for_this_job !== false };
  }
  return { message: `No ${kind === "reset" ? "password reset" : "verification"} email from Workday arrived after ${WD_INBOX_CHECKS} checks a minute apart. ${manual}` };
}

// Workday says the new password is not allowed (reused, too weak): a fresh one is generated once.
const WD_PASSWORD_REJECTED = /previous|recent|history|already used|same as|requirement|must (contain|include|be)|too (short|weak)|not (meet|allowed)|invalid password/i;

const WD_UNVERIFIED = /verify your (account|e-?mail)|email has been sent to you|activate your account|account (is )?not (yet )?(verified|activated)/i;
const WD_NEEDS_RESET = /(need|must|required) to reset your password|click forgot password|password (has )?expired/i;

const WD_STATUS = {
  apply: "Opening the application…",
  applyManually: "Choosing Apply Manually…",
  create: "Creating your Workday account…",
  toSignIn: "Signing in to your Workday account…",
  signIn: "Signing in to your Workday account…",
  toForgot: "Your saved Workday password did not work. Resetting it…",
};

/**
 * Click through to the application form: Apply → Apply Manually → Create Account or Sign In with the saved
 * password. When the saved password does not work: Forgot your password? → Reset Password → the reset link from
 * the connected inbox → set the saved password → Sign In → the application. Returns { ok } or { ok: false, message }.
 */
export async function reachWorkdayForm(tabId, engine, email) {
  const stopped = () => !state.autofill.active || state.autofill.loopStop;
  const fail = (message) => ({ ok: false, message });
  const userId = state.user && state.user.user_id;
  // This job's page: emailed links are matched to it, and it is reopened when a link leads elsewhere.
  const jobTab = await chrome.tabs.get(tabId).catch(() => null);
  const jobUrl = (jobTab && jobTab.url) || "";
  let resetForThisJob = true;
  let actedOnce = false; // a gate action was taken (Apply, Create Account, Sign In...)
  let emailChooserClicks = 0; // "Sign in with email" pressed on a sign-in chooser
  let creds = null;
  let last = "";
  let verified = false;
  let pending = 0; // rounds spent waiting for a signed-in session's application to load
  let reloaded = false;
  let wantSignIn = false; // next WD_GATE: switch Create Account to Sign In
  let wantForgot = false; // next WD_GATE: open Forgot your password?
  let wantCreate = false; // next WD_GATE: Sign In -> Create Account
  let triedCreate = false;
  let backToJob = false; // reopened the posting after an email link left the job
  let slowLoads = 0; // extra waits for a page still on Workday's loading screen
  let notReady = 0; // rounds an account page showed no button to press yet // Create Account was pressed (or tried after a failed sign-in)
  let triedSignIn = false;
  let triedForgot = false;
  let resetDone = false;
  let newPassword = false; // a fresh password was generated after Workday rejected the saved one
  // The verification email can only be newer than the account: before NAO made it, look back ten minutes.
  let accountAt = Date.now() / 1000 - 600;
  for (let round = 0; round < WD_GATE_ROUNDS; round++) {
    if (stopped()) return { ok: false, stopped: true };
    await waitTabSettled(tabId);
    await chrome.runtime.sendMessage({ type: "AUTOFILL_INJECT", tabId, engine: engine.scripts }).catch(() => null);
    let page = null;
    let res = null;
    // Workday renders the posting and the account form a moment after load; the sign-in page after Apply is slow.
    for (let i = 0; i < 30 && !stopped(); i++) {
      res = await tabSend(tabId, { type: "WD_GATE", creds, toSignIn: wantSignIn, forgot: wantForgot, toCreate: wantCreate }, 0).catch(() => null);
      if (!res) {
        // No answer: the page navigated after the engine was injected. Inject it into the new page.
        await waitTabSettled(tabId);
        await chrome.runtime.sendMessage({ type: "AUTOFILL_INJECT", tabId, engine: engine.scripts }).catch(() => null);
      }
      page = res && res.page;
      if (page && page !== "loading") break;
      await delay(800);
    }
    // The chooser or Create Account came first (Sign in with email / Sign In pressed): ask again on the next page.
    const keepForgot = wantForgot && res && (res.acted === "toEmailSignIn" || res.acted === "toSignIn");
    const askedCreate = wantCreate;
    wantSignIn = false;
    wantCreate = false;
    wantForgot = keepForgot;
    if (page === "form") return { ok: true };
    if (page === "gone") {
      return fail("This Workday posting no longer exists: the career site says the page is gone, so the job is closed.");
    }
    // The site is still loading (some tenants take 30 s or more): keep waiting a while before giving up on it.
    if (page === "loading" && slowLoads++ < 3) {
      round--;
      continue;
    }
    if (page === "blocked") {
      return fail("Workday's security check blocked this page (it shows \"Security Check\" with a Support ID). Wait a while or try another network, then press Fill again.");
    }
    if (page === "loading") {
      return fail("This Workday page never finished loading (it stayed on the loading dots for minutes). The career site may be down or filtering this network: reload it or try again later, then press Fill again.");
    }
    if (!page) {
      // Nothing done yet: the step loop reads the page as before. After a click, an unknown page is not the form.
      if (!actedOnce) return { ok: true };
      // An email link (verify / reset) can land on Candidate Home, signed in but away from the job: go back to it.
      if ((verified || resetDone) && !backToJob && jobUrl) {
        backToJob = true;
        await chrome.tabs.update(tabId, { url: jobUrl }).catch(() => null);
        await delay(3000);
        round--;
        continue;
      }
      return fail("Workday did not open the application or its sign-in page after Apply. Open it yourself, then press Fill again.");
    }
    const acted = (res && res.acted) || "";
    const why = res && res.error ? ` Workday says: ${res.error}` : "";

    // Signed in, but the account form is still on screen: give the application time to load, then reload once.
    if (acted === "pending") {
      round--;
      if (pending++ < 8) {
        setAutofill({ loopStatus: "Opening the application…" });
        await delay(2000);
        continue;
      }
      if (reloaded) return fail("Signed in to Workday, but the application did not open. Open it from the posting, then press Fill again.");
      reloaded = true;
      pending = 0;
      await chrome.tabs.reload(tabId).catch(() => null);
      await delay(3000);
      continue;
    }

    if (page === "verifyEmail") {
      if (verified) return fail("Workday still asks to verify the email after its link was opened. Sign in on this page, then press Fill again.");
      // Workday emailed an activation link: take it from the connected inbox, open it, then sign in.
      const link = await waitInboxLink(jobUrl, accountAt, stopped, "verify");
      if (stopped()) return { ok: false, stopped: true };
      if (!link.url) return fail(link.message);
      verified = true;
      setAutofill({ loopStatus: "Verifying your Workday account…" });
      await chrome.tabs.update(tabId, { url: link.url }).catch(() => null);
      await delay(3000);
      last = "";
      continue;
    }

    // Every account page needs the login: the profile email and the password NAO saved for Workday.
    if (["createAccount", "signIn", "forgotPassword", "resetPassword"].includes(page) && !creds) {
      if (!email) return fail("Your profile has no email, so NAO cannot sign in to Workday. Sign in yourself, then press Fill again.");
      creds = await workdayCredentials(email);
      accountAt = Date.now() / 1000;
      setAutofill({ account: { login: creds.email, password: creds.password } });
      round--;
      continue;
    }

    // The account form is still rendering (no button to press yet): look again shortly.
    if ((page === "signIn" || page === "createAccount") && creds && !acted && !askedCreate && notReady++ < 6) {
      round--;
      await delay(1500);
      continue;
    }
    // Sign In has no Create Account link on this site: the account exists, so reset its password.
    if (askedCreate && page === "signIn" && !acted && !triedForgot) {
      triedForgot = true;
      wantForgot = true;
      last = "";
      continue;
    }
    if (acted === "toForgot") {
      setAutofill({ loopStatus: WD_STATUS.toForgot });
      last = "";
      await delay(2500);
      continue;
    }

    if (page === "forgotPassword") {
      if (acted !== "requestReset") return fail("Could not request a Workday password reset. Use Forgot your password? on this page, then press Fill again.");
      if (res.error) return fail(`Workday did not send the password reset email.${why} Finish this page yourself, then press Fill again.`);
      // The reset email can only be newer than this click (a few seconds of clock slack).
      const requestedAt = Date.now() / 1000 - 10;
      const link = await waitInboxLink(jobUrl, requestedAt, stopped, "reset");
      if (stopped()) return { ok: false, stopped: true };
      if (!link.url) return fail(link.message);
      // Reset tokens belong to the account: the newest link is the valid one even when it redirects to another job.
      resetForThisJob = link.forThisJob;
      setAutofill({ loopStatus: "Opening the password reset page…" });
      await chrome.tabs.update(tabId, { url: link.url }).catch(() => null);
      await delay(3000);
      last = "";
      continue;
    }

    if (page === "resetPassword") {
      if (acted !== "reset") return fail("Could not set the new Workday password. Set it on this page, sign in, then press Fill again.");
      if (res.error) {
        if (!newPassword && WD_PASSWORD_REJECTED.test(res.error)) {
          // Workday will not take the saved password here: save a fresh one and type that instead.
          newPassword = true;
          creds = { ...creds, password: await portalPasswordForNewAccount() };
          await storage.saveAtsCredential(userId, WD_CREDENTIAL_HOST, { login: creds.email, password: creds.password }).catch(() => null);
          setAutofill({ account: { login: creds.email, password: creds.password }, loopStatus: "Workday wants a different password. Saving a new one…" });
          last = "";
          continue;
        }
        return fail(`Workday did not accept the new password.${why} Set it on this page, sign in, then press Fill again.`);
      }
      resetDone = true;
      last = "";
      if (!resetForThisJob && jobUrl) {
        // The link redirects to another job's application: open this job and sign in from its own Apply.
        setAutofill({ loopStatus: "Password reset. Opening this job to sign in…" });
        await chrome.tabs.update(tabId, { url: jobUrl }).catch(() => null);
        await delay(3000);
        continue;
      }
      setAutofill({ loopStatus: "Password reset. Signing in…" });
      await delay(2500);
      continue;
    }

    if (acted === "toEmailSignIn") {
      if (emailChooserClicks++ >= 2) {
        return fail('Workday\'s "Sign in with email" did not open the sign-in form. Sign in yourself, then press Fill again.');
      }
      actedOnce = true;
      round--;
      setAutofill({ loopStatus: WD_STATUS.signIn });
      await delay(1500);
      continue;
    }

    // Workday requires a reset first ("You need to reset your password due to an administrator request"):
    // go straight to Forgot your password?
    if ((page === "signIn" || page === "createAccount") && WD_NEEDS_RESET.test((res && res.error) || "") && !triedForgot) {
      triedForgot = true;
      wantForgot = true;
      last = "";
      setAutofill({ loopStatus: "Workday asks for a password reset. Resetting it…" });
      continue;
    }
    // Sign In on an account that was never activated: Workday emails a fresh verification link instead
    // ("An email has been sent to you. Please verify your account."). Open that link, then sign in again.
    if (page === "signIn" && WD_UNVERIFIED.test((res && res.error) || "")) {
      if (verified) return fail("Workday still asks to verify the email after its link was opened. Sign in on this page, then press Fill again.");
      // Ask for a fresh verification email when the page offers it; otherwise the one Workday just sent.
      // With no way to ask again, an unused verification link from this site in the last day still works.
      let since = Date.now() / 1000 - 86400;
      const asked = await tabSend(tabId, { type: "WD_GATE", creds, requestVerify: true }, 0).catch(() => null);
      if (asked && asked.acted === "requestVerify") since = Date.now() / 1000 - 15;
      setAutofill({ loopStatus: "Waiting for Workday's verification email…" });
      const link = await waitInboxLink(jobUrl, since, stopped, "verify");
      if (stopped()) return { ok: false, stopped: true };
      if (!link.url) {
        return fail(`Workday says it emailed a verification link to ${email}, but it has not reached your connected inbox. Check spam, open the link, then press Fill again.`);
      }
      verified = true;
      setAutofill({ loopStatus: "Verifying your Workday account…" });
      await chrome.tabs.update(tabId, { url: link.url }).catch(() => null);
      await delay(3000);
      last = "";
      continue;
    }
    const step = `${page}:${acted}`;
    // Sign In with the saved password failed (an error, or the same page again): reset the password once.
    if (page === "signIn" && acted === "signIn" && (res.error || step === last)) {
      // No account on this site yet (Sign In opened first): create it. If it exists, Workday says so and the
      // next failed sign-in resets the password. A reset email is never sent for an account that does not exist.
      if (!triedCreate) {
        triedCreate = true;
        wantCreate = true;
        last = "";
        setAutofill({ loopStatus: WD_STATUS.create });
        continue;
      }
      if (!triedForgot) {
        triedForgot = true;
        wantForgot = true;
        last = "";
        continue;
      }
      const after = resetDone ? " even after the password reset" : "";
      return fail(`Workday did not accept the sign-in${after}.${why} Finish this page yourself, then press Fill again.`);
    }
    // Create Account pressed twice with no error and no progress: the account most likely exists already (an
    // earlier run made it). Sign in with the same saved password instead.
    if (step === last && page === "createAccount" && !(res && res.error) && !triedSignIn) {
      triedSignIn = true;
      wantSignIn = true;
      last = "";
      setAutofill({ loopStatus: WD_STATUS.toSignIn });
      continue;
    }
    if (step === last || !acted) {
      const what =
        page === "signIn" ? "Workday did not accept the sign-in." : page === "createAccount" ? "Workday did not create the account." : "Could not open the Workday application.";
      return fail(`${what}${why} Finish this page yourself, then press Fill again.`);
    }
    if (acted === "create") triedCreate = true;
    last = step;
    actedOnce = true;
    setAutofill({ loopStatus: WD_STATUS[acted] || "Opening the application…" });
    await delay(2500);
  }
  return fail("Could not reach the Workday application form. Open it yourself, then press Fill again.");
}

// Workday: fetch the canonical structured profile (respecting the user's
// original/tailored resume preference), optionally attach the generated resume
// file, and tell the in-page engine to fill the current step. Auto-advance is
// OFF - the user reviews and clicks Continue between steps.
export async function startWorkdayAutofill(tab, engine) {
  const job = state.job;
  if (!job || !job.job_id) {
    toast("Open a job from your list first so we know which profile to use.");
    return;
  }
  setState({ autofill: { ...emptyAutofill(), active: true, running: true, tabId: tab.id, engine } });
  let profile;
  try {
    profile = await getAutofillProfile(job.job_id);
  } catch (err) {
    setAutofill({ running: false, done: true, error: "Could not load your profile: " + ((err && err.message) || err) });
    return;
  }
  if (!(await passWorkdayGate(tab.id, engine, profile))) return;

  // Best-effort resume attachment. The server returns the tailored file or the
  // original resume, following the account's "Resume for applications" setting.
  let resumeFile = null;
  try {
    resumeFile = await downloadApplicationResume(job.job_id);
    debugLog("[workday] resume PDF downloaded:", (resumeFile && resumeFile.filename) || "(unnamed)", "b64=", resumeFile && resumeFile.base64 && resumeFile.base64.length);
  } catch (e) {
    console.warn("[workday] resume PDF download failed:", (e && e.message) || e);
    resumeFile = null;
    toast((e && e.message) || "Could not prepare your resume PDF for upload. Attach it on the page manually.");
  }

  // Auto-advance: drive the whole flow (fill → flush → recover → Save) until the
  // Review page. Otherwise fill just the current step and hand back to the user.
  if (state.autoAdvance) {
    setAutofill({ autoLoop: true, loopStop: false, loopFinished: null });
    await autoAdvanceWorkday(tab.id, profile, resumeFile);
    return;
  }

  try {
    const runSeq = ++wdRunSeq;
    await chrome.tabs.sendMessage(tab.id, {
      type: "WD_RUN",
      profile,
      options: { autoAdvance: false, resumeFile, newAttempt: true },
      runSeq,
    });
    armWorkdayWatchdog();
  } catch (err) {
    setAutofill({ running: false, done: true, error: "Could not reach the page: " + ((err && err.message) || err) });
  }
}

// ── Workday auto-advance loop ────────────────────────────────────────────────
// Owns the multi-step flow from the side panel because only this context can
// (a) focus the tab to flush the page's deferred text/date commits and (b) run
// the LLM recovery round-trip. Per step: fill → focus-flush → validate →
// (LLM recover + re-flush if needed) → Save & Continue. Stops at Review, when
// stuck, when errors persist after recovery, or when the user hits Stop.
const WD_MAX_STEPS = 9;
// Per step: hard cap on WD_RUN fill passes (initial + recoveries). 2 = one initial
// full fill + ONE targeted recovery. Workday only surfaces most required-field
// errors AFTER "Save and Continue", so a single recovery pass is required to fix
// them. The recovery re-fills ONLY the fields Workday flagged (options.onlyInvalid),
// never the whole step, already-committed fields are left untouched, so this is
// not the "re-type everything" churn the one-pass design guarded against.
const WD_MAX_STEP_FILLS = 2;
// Per step: how many Save attempts. One targeted onlyInvalid recovery may run
// between attempts (see the loop). 3 = initial Save → recover+Save → one buffer
// Save (slow-nav / late validation UI).
const WD_MAX_SAVE_ATTEMPTS = 3;

// Wait for the page to finish a WD_RUN fill (resolved via the WD_DONE handler).
// The My Experience step can be slow (panel adds wait ~20s each + LLM matches),
// so allow generous headroom before giving up.
function waitWorkdayFill(timeoutMs = 180000) {
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      wdStepWaiter = null;
      resolve({ timeout: true });
    }, timeoutMs);
    wdStepWaiter = (payload) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      wdStepWaiter = null;
      resolve(payload || {});
    };
  });
}

// Give the application tab real OS focus so the page's window 'focus' fires and
// flushes deferred commits, then ask the engine to flush as an explicit backstop.
async function focusPageAndFlush(tabId) {
  // Auto-apply sets a gate that wakes the background tab without bringing it forward.
  const gate = focusGate();
  if (gate) {
    await Promise.resolve(gate(tabId)).catch(() => {});
  } else {
    try {
      const tab = await chrome.tabs.get(tabId);
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.tabs.update(tabId, { active: true });
    } catch {
      /* tab/window may be gone */
    }
  }
  await delay(450); // let the focus event settle (may still be false with side panel open)
  const flush = await tabSend(tabId, { type: "WD_FLUSH" }, 0);
  try {
    debugLog("[workday] focusPageAndFlush:", flush);
  } catch {}
  await delay(150);
}

async function fillCurrentStep(tabId, profile, resumeFile, extraOptions) {
  if (state.autofill.loopStop || !state.autofill.active) return { aborted: true };
  const runSeq = ++wdRunSeq;
  const wait = waitWorkdayFill();
  const options = { autoAdvance: false, resumeFile, ...(extraOptions || {}) };
  try {
    await tabSend(tabId, { type: "WD_RUN", profile, options, runSeq }, 0);
  } catch (err) {
    if (wdStepWaiter) wdStepWaiter({ error: (err && err.message) || String(err) });
  }
  // Stop may have resolved the waiter while tabSend was in flight.
  if (state.autofill.loopStop) {
    void tabBroadcast(tabId, { type: "WD_ABORT", minRunSeq: wdRunSeq });
  }
  return wait;
}

function workdayReallyAdvanced(fromStep, next) {
  if (!next || !next.advanced || (next && next.aborted)) return false;
  const after = next.after;
  // Prefer distinct step ids (questions_1_of_2 → questions_2_of_2).
  if (after && after !== fromStep && after !== "generic") return true;
  // Fallback: page title changed while step id stayed collapsed (legacy "questions").
  if (next.beforeHeading && next.afterHeading && next.afterHeading !== next.beforeHeading) {
    return true;
  }
  return false;
}

function aaLog(...args) {
  try {
    debugLog("[workday][AA]", ...args);
  } catch {
    /* ignore */
  }
  try {
    const line = args
      .map((a) => {
        try {
          return typeof a === "string" ? a : JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(" ");
    pushAaLog("[panel] " + line);
  } catch {
    /* ignore */
  }
}

let aaLogBuffer = [];
let aaLogFlushTimer = null;

function pushAaLog(line) {
  if (!state.autofill || !state.autofill.active) return;
  aaLogBuffer.push({ t: Date.now(), line: String(line || "").slice(0, 1000) });
  if (aaLogFlushTimer) return;
  aaLogFlushTimer = setTimeout(() => {
    aaLogFlushTimer = null;
    const prev = Array.isArray(state.autofill.aaLogs) ? state.autofill.aaLogs : [];
    const next = [...prev, ...aaLogBuffer].slice(-400);
    aaLogBuffer = [];
    setAutofill({ aaLogs: next });
  }, 120);
}

async function autoAdvanceWorkday(tabId, profile, resumeFile) {
  const loopStopped = () => state.autofill.loopStop || !state.autofill.active;
  // First WD_RUN of this session clears the failed-field skip set; recoveries keep it.
  let sessionFresh = true;
  aaLog("loop start", {
    tabId,
    WD_MAX_STEPS,
    WD_MAX_STEP_FILLS,
    WD_MAX_SAVE_ATTEMPTS,
    autoSubmit: submitAllowed(),
  });

  // Reached the Review step. If submitting is allowed (see submitAllowed),
  // click the final Submit and confirm the thank-you page; otherwise stop at
  // Review so the user submits manually. Always ends the loop.
  const finishAtReview = async () => {
    if (!submitAllowed()) return finishLoop("review");
    if (loopStopped()) return finishLoop("stopped");
    setAutofill({ loopStatus: "Submitting application…" });
    aaLog("phase: AUTO-SUBMIT, clicking Submit on Review", {});
    const res = await tabSend(tabId, { type: "WD_SUBMIT" }, 0);
    aaLog("WD_SUBMIT result", res || {});
    if (loopStopped() || (res && res.aborted)) return finishLoop("stopped");
    // Confirm the submission actually landed (thank-you / submitted page).
    await delay(900);
    if (loopStopped()) return finishLoop("stopped");
    const d = await tabSend(tabId, { type: "WD_DETECT" }, 0);
    const submitted = !!(res && res.submitted) || (d && d.step === "submitted");
    if (submitted) {
      finishLoop("submitted");
      await handleApplicationSubmitted({
        reason: "wd-auto-submit",
        jobId: state.job && state.job.job_id,
      });
      return;
    }
    // Submit didn't confirm, leave the user on Review to finish manually.
    aaLog("auto-submit did not confirm, leaving at Review", { res, detect: d });
    return finishLoop("review");
  };
  try {
    for (let i = 0; i < WD_MAX_STEPS; i++) {
      if (loopStopped()) return finishLoop("stopped");

      let det = await tabSend(tabId, { type: "WD_DETECT" }, 0).catch(() => null);
      // The first step can render a few seconds after sign-in: look again before calling the page step-less.
      for (let t = 0; i === 0 && !(det && det.step) && t < 8 && !loopStopped(); t++) {
        await delay(1000);
        det = await tabSend(tabId, { type: "WD_DETECT" }, 0).catch(() => null);
      }
      const step = det && det.step;
      aaLog("outer detect", {
        i,
        step,
        heading: det && det.heading,
        href: det && det.href,
        label: wdStepLabel(step),
      });
      if (step === "submitted") {
        finishLoop("submitted");
        await handleApplicationSubmitted({
          reason: "wd-detect-submitted",
          jobId: state.job && state.job.job_id,
        });
        return;
      }
      if (!step) return finishLoop(state.autofill.reports.length ? "done" : "none");
      if (step === "review") return finishAtReview();

      const label = wdStepLabel(step);
      let fillsUsed = 0;
      const runFill = async (extraOptions) => {
        if (loopStopped()) return { aborted: true };
        if (fillsUsed >= WD_MAX_STEP_FILLS) {
          aaLog("runFill SKIPPED, fill budget exhausted", {
            label,
            step,
            fillsUsed,
            WD_MAX_STEP_FILLS,
            onlyInvalid: extraOptions && extraOptions.onlyInvalid,
          });
          return { skipped: true };
        }
        fillsUsed += 1;
        const opts = { ...(extraOptions || {}), newAttempt: sessionFresh };
        sessionFresh = false;
        aaLog("runFill START", {
          label,
          step,
          fillsUsed,
          newAttempt: opts.newAttempt,
          onlyInvalidCount: Array.isArray(opts.onlyInvalid) ? opts.onlyInvalid.length : 0,
          onlyInvalid: opts.onlyInvalid,
        });
        const result = await fillCurrentStep(tabId, profile, resumeFile, opts);
        aaLog("runFill DONE", {
          label,
          step,
          fillsUsed,
          aborted: !!(result && result.aborted),
          skipped: !!(result && result.skipped),
          error: result && result.error,
          reports: (result && result.reports) || [],
        });
        return result;
      };

      // Initial fill of the step.
      setAutofill({ loopStatus: `Filling ${label}…` });
      aaLog("phase: INITIAL FILL", { label, step, heading: det && det.heading });
      const fill = await runFill();
      if (fill.aborted || loopStopped()) return finishLoop("stopped");
      if (fill.error) return finishLoop("error", fill.error);

      // Clear validation and advance. If validation is dirty (pre-save OR after
      // Save reveals required errors), re-fill ONLY the flagged fields
      // (options.onlyInvalid) once, bounded by WD_MAX_STEP_FILLS, then Save
      // again. Committed fields are never re-touched, so this recovers a genuinely
      // failed field without re-harvesting the whole step.
      let advanced = false;
      let lastNames = [];
      // Re-fill just the fields Workday flagged. Returns "ok" | "aborted" | "error"
      // | "skipped" (budget exhausted). Callers decide how to proceed.
      const recoverInvalid = async (invalidFields, at) => {
        if (fillsUsed >= WD_MAX_STEP_FILLS) return { status: "skipped" };
        if (!Array.isArray(invalidFields) || !invalidFields.length) return { status: "skipped" };
        aaLog("phase: RECOVERY refill invalid fields", {
          at,
          label,
          step,
          fillsUsed,
          onlyInvalid: invalidFields,
        });
        setAutofill({ loopStatus: `Fixing ${label}…` });
        const rec = await runFill({ onlyInvalid: invalidFields });
        if (rec.aborted || loopStopped()) return { status: "aborted" };
        if (rec.error) return { status: "error", error: rec.error };
        if (rec.skipped) return { status: "skipped" };
        return { status: "ok" };
      };
      for (let attempt = 0; attempt < WD_MAX_SAVE_ATTEMPTS && !advanced; attempt++) {
        if (loopStopped()) return finishLoop("stopped");
        setAutofill({ loopStatus: `Committing ${label}…` });
        await focusPageAndFlush(tabId);
        if (loopStopped()) return finishLoop("stopped");

        let v = await tabSend(tabId, { type: "WD_VALIDATE" }, 0);
        aaLog("pre-save VALIDATE", {
          attempt: attempt + 1,
          label,
          step,
          fillsUsed,
          clean: v && v.clean,
          errorCount: v && v.errorCount,
          invalidFields: v && v.invalidFields,
        });
        if (v && !v.clean) {
          lastNames = (v.invalidFields || []).map((f) => f.label || f.key).filter(Boolean);
          debugLog(`[workday] auto-advance: ${label} pre-save errors`, v.invalidFields);
          aaLog("WARN: dirty validation before Save, retrying failed fields", { label, lastNames });
          const rec = await recoverInvalid(v.invalidFields, "pre-save");
          if (rec.status === "aborted") return finishLoop("stopped");
          if (rec.status === "error") return finishLoop("error", rec.error);
          if (rec.status === "ok") {
            // Re-flush and re-validate before deciding to Save.
            await focusPageAndFlush(tabId);
            if (loopStopped()) return finishLoop("stopped");
            v = await tabSend(tabId, { type: "WD_VALIDATE" }, 0);
            aaLog("post-recovery VALIDATE (pre-save)", {
              attempt: attempt + 1,
              clean: v && v.clean,
              errorCount: v && v.errorCount,
              invalidFields: v && v.invalidFields,
            });
            if (v && !v.clean) {
              lastNames = (v.invalidFields || []).map((f) => f.label || f.key).filter(Boolean);
            }
          }
        }

        // Try to advance.
        aaLog("phase: ADVANCE click Save/Continue", {
          attempt: attempt + 1,
          label,
          step,
          fillsUsed,
          validateClean: v && v.clean,
          invalidStill: v && v.invalidFields,
        });
        setAutofill({ loopStatus: `Advancing from ${label}…` });
        const next = await tabSend(tabId, { type: "WD_NEXT" }, 0);
        aaLog("WD_NEXT result", {
          ok: next && next.ok,
          advancedFlag: next && next.advanced,
          before: next && next.before,
          after: next && next.after,
          beforeHeading: next && next.beforeHeading,
          afterHeading: next && next.afterHeading,
          reallyAdvanced: workdayReallyAdvanced(step, next),
        });
        if (loopStopped() || (next && next.aborted)) return finishLoop("stopped");
        if (workdayReallyAdvanced(step, next)) {
          // Re-detect: reject false positives from transient detectStep flips.
          const confirm = await tabSend(tabId, { type: "WD_DETECT" }, 0);
          const confirmStepOk =
            confirm && confirm.step && confirm.step !== step && confirm.step !== "generic";
          const confirmHeadingOk =
            next.afterHeading &&
            confirm &&
            confirm.heading &&
            confirm.heading === next.afterHeading &&
            next.beforeHeading &&
            confirm.heading !== next.beforeHeading;
          aaLog("advance confirm", {
            confirmStep: confirm && confirm.step,
            confirmHeading: confirm && confirm.heading,
            confirmStepOk,
            confirmHeadingOk,
          });
          if (confirmStepOk || confirmHeadingOk) {
            advanced = true;
            aaLog("ADVANCED OK → next outer step", { from: step, to: confirm && confirm.step });
            break;
          }
          debugLog(`[workday] auto-advance: ${label} false advance ignored`, next, confirm);
          aaLog("false advance ignored", { next, confirm });
        }

        // Didn't advance - re-validate; Workday likely just revealed errors on Save.
        await focusPageAndFlush(tabId);
        if (loopStopped()) return finishLoop("stopped");
        v = await tabSend(tabId, { type: "WD_VALIDATE" }, 0);
        aaLog("post-save VALIDATE", {
          attempt: attempt + 1,
          clean: v && v.clean,
          errorCount: v && v.errorCount,
          invalidFields: v && v.invalidFields,
        });
        if (v && !v.clean) {
          lastNames = (v.invalidFields || []).map((f) => f.label || f.key).filter(Boolean);
          debugLog(`[workday] auto-advance: ${label} post-save errors`, v.invalidFields);
          const rec = await recoverInvalid(v.invalidFields, "post-save");
          if (rec.status === "aborted") return finishLoop("stopped");
          if (rec.status === "error") return finishLoop("error", rec.error);
          if (rec.status === "ok") {
            // Recovery filled the flagged fields, let the next attempt re-flush,
            // re-validate, and Save again.
            aaLog("post-save recovery done, retrying Save", { lastNames, fillsUsed });
            continue;
          }
          // No budget left (or nothing to retry), surface the fields to the user.
          aaLog("WARN: post-save dirty, recovery budget exhausted; surface to user", {
            lastNames,
            fillsUsed,
          });
          break;
        } else {
          // No detectable error but it didn't move - maybe a slow navigation.
          // WD_NEXT now keeps polling through step:null; this is only a short backup.
          await delay(700);
          if (loopStopped()) return finishLoop("stopped");
          const d2 = await tabSend(tabId, { type: "WD_DETECT" }, 0);
          aaLog("slow-nav redetect", { d2 });
          if (d2 && d2.step && d2.step !== step && d2.step !== "generic") {
            advanced = true;
            break;
          }
          debugLog(`[workday] auto-advance: ${label} did not advance and no errors detected (attempt ${attempt + 1})`);
          aaLog("stuck: no advance, no errors", { attempt: attempt + 1, label, step });
        }
      }

      if (loopStopped()) return finishLoop("stopped");
      if (!advanced) {
        // Post-submit confirmation can look like a dead-end step; Complete & Next.
        const recheck = await tabSend(tabId, { type: "WD_DETECT" }, 0);
        aaLog("step FAILED to advance", { label, step, lastNames, recheck });
        if (recheck && recheck.step === "submitted") {
          finishLoop("submitted");
          await handleApplicationSubmitted({
            reason: "wd-stuck-submitted",
            jobId: state.job && state.job.job_id,
          });
          return;
        }
        if (recheck && recheck.step === "review") return finishAtReview();
        // A page-level error the candidate has to handle (e.g. "You must complete the assessment test to continue
        // with your job application. Take Assessment"): say what Workday asks for.
        const pageV = await tabSend(tabId, { type: "WD_VALIDATE" }, 0).catch(() => null);
        const pageErr = String((pageV && pageV.alertText) || "").replace(/^Error-\s*Page Error\s*/i, "");
        if (/assessment/i.test(pageErr)) {
          return finishLoop("needs_user", `Workday asks you to complete an assessment before ${label} can continue. Press Take Assessment on the page, finish it, then press Fill again.`);
        }
        if (!lastNames.length && /Page Error/i.test((pageV && pageV.alertText) || "") && pageErr) {
          return finishLoop("needs_user", `Workday stopped on ${label}: ${pageErr.slice(0, 200)}`);
        }
        // NAO never stores a Social Security number: the candidate types it.
        const ssn = lastNames.filter((n) => /social security|\bssn\b/i.test(n));
        if (ssn.length && ssn.length === lastNames.length) {
          return finishLoop("needs_user", `Workday asks for your Social Security number on ${label} ("${ssn[0].slice(0, 80)}"). NAO does not store it: type it on the page, then press Fill again.`);
        }
        return finishLoop(
          "needs_user",
          lastNames.length ? `Couldn't resolve on ${label}: ${lastNames.join(", ")}` : `Couldn't advance past ${label} (no fixable errors detected).`
        );
      }
      const afterStep = await tabSend(tabId, { type: "WD_DETECT" }, 0);
      aaLog("outer loop continuing after advance", { afterStep });
      if (afterStep && afterStep.step === "submitted") {
        finishLoop("submitted");
        await handleApplicationSubmitted({
          reason: "wd-after-advance-submitted",
          jobId: state.job && state.job.job_id,
        });
        return;
      }
      if (afterStep && afterStep.step === "review") return finishAtReview();
      await delay(600);
    }
    return finishLoop("guard");
  } catch (err) {
    if (loopStopped()) return finishLoop("stopped");
    aaLog("loop ERROR", (err && err.message) || String(err));
    return finishLoop("error", (err && err.message) || String(err));
  }
}

function finishLoop(reason, error) {
  const messages = {
    review: "Reached the Review step - review and submit when you're ready.",
    submitted: "Application submitted, loading next job…",
    done: "Finished the available steps.",
    none: "No Workday application step was detected on this page.",
    stopped: "Auto-advance stopped.",
    stuck: error || "Stopped: could not advance.",
    needs_user: error || "Stopped: some fields need your input.",
    guard: "Stopped after the maximum number of steps.",
    error: error || "Autofill failed.",
  };
  setAutofill({
    running: false,
    done: true,
    autoLoop: true,
    loopStatus: null,
    loopFinished: reason,
    error: reason === "error" ? error || "Autofill failed." : null,
    loopMessage: messages[reason] || "Done.",
  });
}

/** Immediate stop: invalidate runSeq, abort the page engine, unblock the waiter. */
export function stopWorkdayAutofill() {
  wdRunSeq += 1;
  setAutofill({ loopStop: true, loopStatus: "Stopping…" });
  const tabId = state.autofill && state.autofill.tabId;
  if (tabId != null) {
    try {
      void tabBroadcast(tabId, { type: "WD_ABORT", minRunSeq: wdRunSeq });
    } catch {
      /* tab may be gone */
    }
  }
  if (wdStepWaiter) {
    try {
      wdStepWaiter({ aborted: true });
    } catch {
      /* ignore */
    }
  }
  // Single-step (non-loop) runs have no autoAdvanceWorkday to call finishLoop.
  if (state.autofill && state.autofill.running && !state.autofill.autoLoop) {
    setAutofill({
      running: false,
      done: true,
      loopFinished: "stopped",
      loopMessage: "Autofill stopped.",
      loopStatus: null,
    });
  }
}

// If no frame contains a Workday step, none reply - surface that after a wait.
function armWorkdayWatchdog() {
  setTimeout(() => {
    const a = state.autofill;
    if (a.active && a.running && a.engine && a.engine.mode === "workday" && !a.reports.length) {
      setAutofill({ running: false, done: true });
    }
  }, 9000);
}

export async function rerunWorkday() {
  const af = state.autofill;
  if (!af || !af.tabId || !af.engine) return;
  const job = state.job;
  if (!job || !job.job_id) return;
  const tabId = af.tabId;
  const useLoop = state.autoAdvance;
  setAutofill({
    running: true,
    done: false,
    reports: [],
    error: null,
    autoLoop: useLoop,
    loopStop: false,
    loopFinished: null,
    loopMessage: null,
  });
  try {
    const profile = await getAutofillProfile(job.job_id);
    if (!(await passWorkdayGate(tabId, af.engine, profile))) return;
    let resumeFile = null;
    try {
      resumeFile = await downloadApplicationResume(job.job_id);
      debugLog("[workday] resume PDF downloaded:", (resumeFile && resumeFile.filename) || "(unnamed)", "b64=", resumeFile && resumeFile.base64 && resumeFile.base64.length);
    } catch (e) {
      console.warn("[workday] resume PDF download failed:", (e && e.message) || e);
      resumeFile = null;
      toast((e && e.message) || "Could not prepare your resume PDF for upload. Attach it on the page manually.");
    }
    if (useLoop) {
      await autoAdvanceWorkday(tabId, profile, resumeFile);
      return;
    }
    const runSeq = ++wdRunSeq;
    await chrome.tabs.sendMessage(tabId, {
      type: "WD_RUN",
      profile,
      options: { autoAdvance: false, resumeFile, newAttempt: true },
      runSeq,
    });
    armWorkdayWatchdog();
  } catch (err) {
    setAutofill({ running: false, done: true, error: (err && err.message) || String(err) });
  }
}

/** Invalidate any in-flight page run and release the loop's step wait. */
export async function abortWorkdayRun(tabId) {
  wdRunSeq += 1;
  if (tabId != null) {
    try {
      await tabBroadcast(tabId, { type: "WD_ABORT", minRunSeq: wdRunSeq });
    } catch {
      /* tab may be gone */
    }
  }
  if (wdStepWaiter) {
    try {
      wdStepWaiter({ aborted: true });
    } catch {
      /* ignore */
    }
  }
}

const isStale = (msg) => msg.runSeq != null && Number(msg.runSeq) !== wdRunSeq;

/** Messages from the Workday content engine. Returns true when handled. */
export function handleWorkdayMessage(msg) {
  if (!msg.type.startsWith("WD_")) return false;
  const af = state.autofill;
  if (msg.type === "WD_RESOLVE") {
    // After Stop the page waiters are gone; still answer so nothing hangs.
    if (af.loopStop || !af.running) {
      if (af.tabId != null && msg.requestId) {
        chrome.tabs.sendMessage(af.tabId, { type: "WD_RESOLVE_RESULT", requestId: msg.requestId, values: {} }).catch(() => {});
      }
      return true;
    }
    void handleWorkdayResolve(msg);
    return true;
  }
  if (!af.active) return true;
  switch (msg.type) {
    case "WD_PROGRESS":
      if (msg.report) setAutofill({ reports: [...af.reports, msg.report] });
      break;
    case "WD_PHASE":
      if (msg.status) setAutofill({ loopStatus: String(msg.status) });
      break;
    case "WD_AA_LOG":
      if (msg.line) pushAaLog("[page] " + msg.line);
      break;
    case "WD_DONE":
      if (isStale(msg)) break;
      // The auto-advance loop awaits each fill and decides when the run is done.
      if (wdStepWaiter) {
        wdStepWaiter({ reports: msg.reports || [], aborted: !!msg.aborted });
        break;
      }
      if (af.done && af.loopFinished) break;
      setAutofill(
        msg.aborted
          ? { running: false, done: true, loopFinished: "stopped", loopMessage: "Autofill stopped.", loopStatus: null, reports: msg.reports || af.reports }
          : { running: false, done: true, reports: msg.reports || af.reports }
      );
      break;
    case "WD_ERROR":
      if (isStale(msg)) break;
      if (wdStepWaiter) {
        wdStepWaiter({ error: msg.error || "Autofill failed" });
        break;
      }
      if (af.done && af.loopFinished) break;
      setAutofill({ running: false, done: true, error: msg.error || "Autofill failed", reports: msg.reports || af.reports });
      break;
    default:
      break;
  }
  return true;
}
