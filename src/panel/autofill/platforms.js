// Per-platform preparation steps that run before (or between) generic form
// fills: repeating education rows, consent overlays, multi-step portals.

import * as api from "../../api.js";
import * as storage from "../../storage.js";
import { setAutofill, state } from "../state.js";
import { fetchRoleFile } from "./form.js";
import { debugLog, delay, getAutofillProfile, portalPasswordForNewAccount, tabBroadcast, tabSend } from "./shared.js";

// Greenhouse "Discipline" is a fixed-taxonomy dropdown that rarely contains a
// candidate's actual discipline, so (mirroring the Workday standard field-of-
// study) we always set it to one standard value rather than deriving it.
const GREENHOUSE_DEFAULT_DISCIPLINE = "Computer Science";

// Greenhouse: add a repeating education row per profile entry (Workday-style)
// and fill School/Degree/Discipline DETERMINISTICALLY, one control at a time,
// BEFORE the generic fill. Doing it per-row avoids the generic harvest opening
// every education dropdown at once (which stacks the menus open and leaves
// School/Degree unselected). Filled controls then report filled, so the LLM
// pass skips them. Best-effort: a fetch failure just fills Discipline on the
// existing row(s).
export async function prepareGreenhouseEducation(tabId) {
  if (!state.job || !state.job.job_id || tabId == null) return;  let entries = [];
  try {
    const profile = await getAutofillProfile(state.job.job_id);
    if (Array.isArray(profile.education)) {
      entries = profile.education.map((e) => ({
        school: (e && (e.school || e.university_name)) || "",
        degree: (e && e.degree) || "",
      }));
    }
  } catch {
    entries = [];
  }
  const res = await tabSend(tabId, {
    type: "AF_GH_PREP",
    entries,
    discipline: GREENHOUSE_DEFAULT_DISCIPLINE,
  });
  // The frame replies once rows are filled; give React a beat to commit them.
  if (res && res.ok) await delay(300);
}

// ApplyToJob (JazzHR): reveal the hidden resume file input before extraction so
// the engine claims it and the file driver can attach the resume PDF. Mirrors
// the Greenhouse education prep.
export async function prepareApplyToJob(tabId) {
  if (tabId == null) return;
  await tabSend(tabId, { type: "AF_ATJ_PREP" });
  await delay(400);
}

// Manatal (careers-page.com): tick the required terms/privacy consent checkbox
// before extraction so it is already filled for the LLM pass.
export async function prepareManatal(tabId) {
  if (tabId == null) return;
  await tabSend(tabId, { type: "AF_MANATAL_PREP" });
  await delay(200);
}

// Generic custom career pages: click privacy/terms Accept buttons (e.g. "I ACCEPT")
// and tick consent checkboxes before discovery/extract. cleanForLLM strips
// <button>, so this cannot be left to the LLM. No-op on known ATS hosts.
export async function prepareGeneric(tabId) {
  if (tabId == null) return { clicked: 0, ticked: 0, fileWidgets: 0 };
  let res = null;
  try {
    res = await tabSend(tabId, { type: "AF_GENERIC_PREP" });
  } catch {
    res = null;
  }
  await delay(300);
  return {
    clicked: (res && res.clicked) || 0,
    ticked: (res && res.ticked) || 0,
    fileWidgets: (res && res.fileWidgets) || 0,
  };
}

// JobDiva: Apply Now → Quick Apply (No Account) → wait for My Application modal,
// then tick SMS/consent checkboxes. Must finish before AF_AUTOSELECT because the
// form only mounts ~2s after Quick Apply (longer than the in-page retry window).
export async function prepareJobDiva(tabId) {
  if (tabId == null) return { ready: false };
  let res = null;
  try {
    res = await tabSend(tabId, { type: "AF_JD_PREP" });
  } catch {
    res = null;
  }
  await delay(400);
  return {
    ready: !!(res && res.ready),
    ticked: (res && res.ticked) || 0,
    reason: res && res.reason,
  };
}

export async function submitJobDiva(tabId) {
  if (tabId == null) return { clicked: 0, submitted: false, errors: [] };
  let res = null;
  try {
    res = await tabSend(tabId, { type: "AF_JD_SUBMIT" });
  } catch {
    res = null;
  }
  return {
    clicked: (res && res.clicked) || 0,
    submitted: !!(res && res.submitted),
    stillOnForm: !!(res && res.stillOnForm),
    errors: (res && Array.isArray(res.errors) && res.errors) || [],
  };
}

// Jobvite: attach the tailored resume (required) and cover letter (optional)
// through the jv-add-attachment widget before extraction. Done first so that if
// Jobvite parses the resume into any fields, the subsequent LLM text pass still
// overwrites them with the tailored values. Silently no-ops when a document was
// never built for this job or the widget is not on this step.
export async function prepareJobvite(tabId) {
  if (tabId == null || !state.job || !state.job.job_id) return;
  const jobId = state.job.job_id;
  const cache = {};
  try {
    const resumeFile = await fetchRoleFile(jobId, "resume", "", cache);
    if (resumeFile) {
      const r = await tabSend(tabId, { type: "AF_JV_UPLOAD_RESUME", file: resumeFile });
      if (r && r.uploaded) debugLog("[autofill] Jobvite resume attached");
      else console.warn("[autofill] Jobvite resume attach not confirmed:", r);
    }
  } catch (e) {
    console.warn("[autofill] Jobvite resume attach failed:", (e && e.message) || e);
  }
  try {
    const coverFile = await fetchRoleFile(jobId, "cover_letter", "", cache);
    if (coverFile) {
      const c = await tabSend(tabId, { type: "AF_JV_UPLOAD_COVER", file: coverFile });
      if (c && c.uploaded) debugLog("[autofill] Jobvite cover letter attached");
    }
  } catch (e) {
    console.warn("[autofill] Jobvite cover letter attach failed:", (e && e.message) || e);
  }
  await delay(300);
}

// ── iCIMS ────────────────────────────────────────────────────────────────────

async function tabHost(tabId) {
  if (tabId == null) return "";
  try {
    const tab = await chrome.tabs.get(tabId);
    return new URL(tab.url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

// Re-inject the engine bundle after the page navigated under us (iCIMS submits
// the form to upload a resume, which destroys every content script).
async function reinjectEngine(tabId, eng) {
  if (tabId == null) return false;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "AUTOFILL_INJECT",
      tabId,
      engine: (eng && eng.scripts) || "greenhouse",
    });
    return !!(res && res.ok);
  } catch {
    return false;
  }
}

// Ask every frame whether it hosts the iCIMS resume field; the one that does
// answers with { present, attached, parsing, needsCredentials }.
export async function icimsResumeState(tabId) {
  if (tabId == null) return null;
  let replies = [];
  try {
    replies = await tabBroadcast(tabId, { type: "AF_ICIMS_RESUME_STATE" });
  } catch {
    return null;
  }
  for (const r of replies || []) {
    if (r && r.ok && r.present) return r;
  }
  return null;
}

// iCIMS uploads the resume FIRST, not last.
//
// The resume input's own onchange runs
//   this.form.action = this.form.action + '&uploadResume=1'; this.form.submit();
// and the page states "Existing data in the form will be replaced". So the
// upload navigates the tab and iCIMS re-renders the whole profile server-side,
// pre-filled from the parsed resume (the fields carrying bgtparse="true").
// Anything written beforehand is destroyed, which is why this runs before the
// very first extraction instead of after the last write like Lever/Ashby.
//
// Returns true when the caller must re-discover the form (the page reloaded).
export async function uploadIcimsResumeFirst(tabId, eng, ctx) {
  if (tabId == null || !state.job || !state.job.job_id) return false;
  const before = await icimsResumeState(tabId);
  if (!before) return false; // this step has no resume field (later application step)
  if (before.attached) return false; // already uploaded on an earlier run

  setAutofill({ runStatus: "Uploading your resume…" });
  const cache = {};
  const file = await fetchRoleFile(state.job.job_id, "resume", "", cache);
  if (!file) {
    ctx.needsUser.push({
      cid: "icims-resume",
      label: "Resume",
      reason:
        "Upload it yourself before filling anything else - no generated resume exists for this job, and iCIMS reloads the page and replaces the form when a resume is attached.",
    });
    return false;
  }

  try {
    // Broadcast: the upload navigates the page, so the reply usually never
    // arrives. A dead message channel here is the expected outcome, not a error.
    await tabBroadcast(tabId, { type: "AF_ICIMS_UPLOAD_RESUME", file });
  } catch {
    /* page is navigating */
  }

  setAutofill({ runStatus: "Waiting for iCIMS to parse your resume…" });
  setAutofill({ primaryFrameId: null });
  await delay(1500);
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    await reinjectEngine(tabId, eng);
    const st = await icimsResumeState(tabId);
    if (st && st.attached && !st.parsing) return true;
    await delay(1200);
  }
  // The reload never settled. Re-discovering is still the right move: the page
  // may be mid-render and the old handles are detached either way.
  console.warn("[autofill] iCIMS resume upload did not confirm within 45s");
  return true;
}

// Ask every frame where this iCIMS page sits in the application itinerary.
// Only the frame hosting the form answers (portals can be iframed).
export async function icimsStage(tabId) {
  if (tabId == null) return null;
  let replies = [];
  try {
    replies = await tabBroadcast(tabId, { type: "AF_ICIMS_STAGE" });
  } catch {
    return null;
  }
  let best = null;
  let bestScore = -1;
  for (const r of replies || []) {
    if (!r || !r.ok || !r.icims) continue;
    // The frame hosting the live step has both the itinerary and an advance
    // button; prefer it over portal chrome that happens to carry only one.
    const score = (r.hasSubmit ? 2 : 0) + (r.stepsPresent ? 1 : 0);
    if (score > bestScore) {
      best = r;
      bestScore = score;
    }
  }
  return best;
}

// Advance one iCIMS step: click the step's Submit, ride out the full-document
// navigation, re-inject the engine into the new page and confirm we actually
// moved. Unlike SmartRecruiters/Breezy (SPAs that re-render in place), every
// iCIMS step is a real POST that destroys every content script - so "did it
// work?" can only be answered by the freshly injected script on the next page,
// exactly the way uploadIcimsResumeFirst rides out the resume upload.
//
// Returns { advanced, stage, errors }.
export async function icimsAdvance(tabId, eng, fromStage) {
  const before = fromStage || (await icimsStage(tabId));
  if (!before || !before.hasSubmit) return { advanced: false, stage: before, errors: [] };

  try {
    // The click navigates, so the reply is expected to be lost, not an error.
    await tabBroadcast(tabId, { type: "AF_ICIMS_SUBMIT" });
  } catch {
    /* page is navigating */
  }

  // Handles from the old document are dead and frame ids change on reload.
  setAutofill({ fields: [], primaryFrameId: null });
  await delay(1200);

  const deadline = Date.now() + 45000;
  let last = null;
  while (Date.now() < deadline) {
    await reinjectEngine(tabId, eng);
    const st = await icimsStage(tabId);
    if (st) {
      last = st;
      // Moving to a later step is the only proof the POST was accepted; a step
      // that re-renders in place was rejected and now carries the reasons.
      if (before.step && st.step && st.step > before.step) return { advanced: true, stage: st, errors: [] };
      if (st.errors && st.errors.length) return { advanced: false, stage: st, errors: st.errors };
      // No step indicator to compare: fall back to the page's own identity.
      if (!before.step && st.heading && st.heading !== before.heading) {
        return { advanced: true, stage: st, errors: [] };
      }
    }
    await delay(1200);
  }
  return {
    advanced: false,
    stage: last,
    errors: (last && last.errors) || [],
    timedOut: true,
  };
}

// iCIMS pre-pass, run after the resume upload and before extraction. Two field
// groups are written deterministically from the profile because the model
// provably cannot answer them correctly (see content/engine/icims.js):
//
//  * the phone block - Number is autocomplete="tel-national" and iCIMS' own
//    resume parser pre-fills it with the full international string, which reads
//    as "filled" so the generic pass never corrects it; Phone Country Code is a
//    searchable AJAX dropdown offered with no options, which the backend then
//    answers with a bare dial code that matches nothing in the list.
//  * the "Create a login" block - the two password boxes must hold the SAME
//    value and satisfy the complexity rule in their own title attribute.
//
// Both need the canonical autofill profile, so it is fetched once here.
// A multi-step application needs the profile on every step; fetch it once per run.
async function icimsProfile(ctx) {
  if (ctx && "icimsProfile" in ctx) return ctx.icimsProfile;
  let profile = null;
  if (state.job && state.job.job_id) {
    try {
      profile = await getAutofillProfile(state.job.job_id);
    } catch {
      profile = null;
    }
  }
  if (ctx) ctx.icimsProfile = profile;
  return profile;
}

async function icimsGateState(tabId) {
  let replies = [];
  try {
    replies = await tabBroadcast(tabId, { type: "AF_ICIMS_GATE" });
  } catch {
    return null;
  }
  return (replies || []).find((r) => r && r.ok && r.gate) || null;
}

// iCIMS's shared candidate login (login.icims.com, an Auth0 Universal Login page): one account across employers.
// Fills the email on the identifier page and presses Continue; on the password page, uses a password NAO saved
// for an iCIMS portal with this email (an account NAO created), once; otherwise the candidate types it.
// Runs in the page with chrome.scripting (no engine is injected on that origin).
function icimsSharedLoginStep(email, password, allowPassword, allowPress) {
  const shown = (el) => !!el && el.offsetParent !== null && !el.disabled;
  // Auth0's bot check (a captcha widget in the form): the candidate solves it, then presses Continue.
  const captcha = !!document.querySelector(
    '[data-captcha-provider], .ulp-captcha-container, iframe[src*="captcha"], iframe[src*="arkoselabs"], iframe[title*="captcha" i]',
  );
  const user = document.querySelector('input#username, input[name="username"], input[type="email"]');
  const pw = document.querySelector('input#password, input[name="password"][type="password"]');
  const error = Array.from(document.querySelectorAll('[id^="error-element"], .ulp-input-error-message, [role="alert"]'))
    .filter((e) => e.offsetParent !== null)
    .map((e) => (e.textContent || "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ");
  const setValue = (el, v) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    el.focus();
    setter.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  // The form's own Continue (Auth0 names it action=default); never a social-login button.
  const press = (el) => {
    const form = el && el.form;
    const btn =
      form &&
      (form.querySelector('button[type="submit"][name="action"][value="default"]') ||
        form.querySelector('button[type="submit"]:not([data-provider]):not([name="connection"])'));
    if (!btn) return false;
    btn.click();
    return true;
  };
  if (shown(pw)) {
    if (error) return { kind: "password", error };
    if (!allowPassword || !password || captcha) return { kind: "password", pressed: false, captcha };
    if (shown(user) && !user.value && email) setValue(user, email);
    if (pw.value) return { kind: "password", pressed: false };
    setValue(pw, password);
    return { kind: "password", pressed: press(pw) };
  }
  if (shown(user)) {
    if (error) return { kind: "identifier", error };
    if (!email) return { kind: "identifier", pressed: false };
    if (String(user.value || "").trim().toLowerCase() !== email.toLowerCase()) setValue(user, email);
    if (captcha || !allowPress) return { kind: "identifier", pressed: false, captcha };
    return { kind: "identifier", pressed: press(user) };
  }
  return { kind: "other" };
}

async function sharedLoginStep(tabId, email, password, allowPassword, allowPress) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: icimsSharedLoginStep,
      args: [email || "", password || "", !!allowPassword, !!allowPress],
    });
    return (res && res.result) || null;
  } catch {
    return null; // no access to login.icims.com, or the page is navigating
  }
}

/** A password NAO saved for an iCIMS portal account with this email, if any. */
async function savedIcimsPassword(email) {
  const userId = state.user && state.user.user_id;
  try {
    const exact = await storage.getAtsCredential(userId, "login.icims.com");
    if (exact) return exact.password;
    const all = await storage.listAtsCredentials(userId, "icims.com");
    const mine = all.find((c) => !email || !c.login || c.login.toLowerCase() === email.toLowerCase());
    return mine ? mine.password : "";
  } catch {
    return "";
  }
}

const GATE_WAIT_MS = 180_000; // room for the candidate to solve an hCaptcha check
const SIGN_IN_WAIT_MS = 300_000; // room for the candidate to sign in to an existing iCIMS account

/**
 * iCIMS opens every application with "Enter Your Information": the candidate's
 * email, then Next (behind an invisible hCaptcha). Fill the profile email, press
 * Next, and wait for the application to open. A check that hCaptcha shows is the
 * candidate's to solve; the run waits for it and says so.
 *
 * Returns { gate: false } when this page has no gate, { passed: true } once past
 * it, or { blocked: message } when it could not continue.
 */
export async function passIcimsEmailGate(tabId, eng, ctx) {
  const first = await icimsGateState(tabId);
  if (!first) return { gate: false };
  const profile = await icimsProfile(ctx);
  const email =
    (profile && profile.contact && profile.contact.email) ||
    (state.cache && state.cache.profile && state.cache.profile.email) ||
    (state.user && state.user.email) ||
    "";
  if (!email && !first.email) {
    return { blocked: "Add your email to your profile, or type it on the page and click Next, then start autofill again." };
  }
  setAutofill({ runStatus: "Entering your email and continuing…" });
  let replies = [];
  try {
    replies = (await tabBroadcast(tabId, { type: "AF_ICIMS_GATE_SUBMIT", email })) || [];
  } catch {
    /* the page is navigating */
  }
  const answered = replies.filter((r) => r && r.ok);
  if (answered.length && !answered.some((r) => r.pressed)) {
    const why = answered.map((r) => r.why).find(Boolean) || "Next could not be pressed";
    return { blocked: `iCIMS's email step could not be submitted (${why}). Tick its consent boxes, click Next, then start autofill again.` };
  }
  setAutofill({ fields: [], primaryFrameId: null });
  await delay(1500);
  let deadline = Date.now() + GATE_WAIT_MS;
  let asked = false;
  let pendingSince = 0;
  let signingIn = false;
  let savedPassword; // looked up once, when the shared iCIMS login shows
  let identifierTries = 0;
  let lastPressAt = 0;
  let passwordTries = 0;
  while (Date.now() < deadline) {
    // An email that already has an iCIMS candidate account is sent to a password sign-in: the employer's own page,
    // or iCIMS's shared login (login.icims.com, an origin NAO may not be allowed to read). The password is the
    // candidate's to type; the run waits for them and carries on once the application opens.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return { blocked: "The application tab was closed." };
    const onSharedLogin = /^https:\/\/login\.icims\.com\//i.test(tab.url || "");
    if (!onSharedLogin) await reinjectEngine(tabId, eng);
    const gate = onSharedLogin ? null : await icimsGateState(tabId);
    if (!gate) {
      // Past the gate: the application is up (the resume field of the profile step,
      // or a step of the itinerary).
      const stage = onSharedLogin ? null : await icimsStage(tabId);
      if (onSharedLogin || (stage && stage.signIn)) {
        if (!signingIn) {
          signingIn = true;
          deadline = Date.now() + SIGN_IN_WAIT_MS;
        }
        let status = "This email already has an iCIMS account. Sign in on the page and autofill continues by itself.";
        if (onSharedLogin) {
          if (savedPassword === undefined) savedPassword = await savedIcimsPassword(email);
          // Each page is pressed a few times at most: a Continue that keeps failing is the candidate's to sort out.
          // Continue is pressed at most twice, 12s apart: a page that stays put is the candidate's to finish.
          const mayPress = identifierTries < 2 && Date.now() - lastPressAt > 12_000;
          const step = await sharedLoginStep(tabId, email, savedPassword, passwordTries < 1, mayPress);
          if (step && step.captcha) {
            status = "iCIMS shows a quick check on its sign-in page. Complete it, click Continue, and autofill carries on.";
          } else if (step && step.kind === "identifier") {
            if (step.pressed) {
              identifierTries++;
              lastPressAt = Date.now();
            }
            status =
              identifierTries >= 2 && !step.pressed && Date.now() - lastPressAt > 12_000
                ? "Continue on the iCIMS sign-in page did not go through. Click Continue there and autofill carries on."
                : "Entering your email on the iCIMS sign-in page…";
          } else if (step && step.kind === "password") {
            if (step.pressed) {
              passwordTries++;
              status = "Signing in to iCIMS with the password NAO saved…";
              await delay(3000);
            } else {
              status = step.error
                ? `iCIMS did not accept the sign-in (${step.error}). Enter your iCIMS password on the page and autofill continues.`
                : "Enter your iCIMS password on the page (it is your iCIMS account, not NAO's) and autofill continues by itself.";
            }
          } else if (step && step.error) {
            status = `iCIMS sign-in: ${step.error}`;
          }
        }
        if (state.autofill.runStatus !== status) setAutofill({ runStatus: status });
        await delay(1500);
        continue;
      }
      if ((await icimsResumeState(tabId)) || (stage && stage.stepsPresent)) return { passed: true };
    } else if (gate.challenge && !asked) {
      asked = true;
      setAutofill({ runStatus: "iCIMS shows a quick check (hCaptcha). Complete it on the page and autofill continues." });
    } else if (gate.pending && gate.hidden && !gate.challenge) {
      // Next was pressed and hCaptcha's invisible check is not finishing in the background tab: the person's step.
      pendingSince = pendingSince || Date.now();
      if (Date.now() - pendingSince > 30_000) {
        return {
          blocked:
            "iCIMS is running its human check (hCaptcha) on the email step and it did not finish in the background. Open the tab, complete the check if one shows, click Next, then start autofill again.",
        };
      }
    } else {
      pendingSince = 0;
    }
    await delay(1500);
  }
  if (signingIn) {
    return { blocked: "This email already has an iCIMS account. Sign in on the page, then start autofill again." };
  }
  return {
    blocked: asked
      ? "The iCIMS check was not completed. Complete it on the page, click Next, then start autofill again."
      : "iCIMS stayed on its email step after Next. Click Next on the page (sign in if it asks), then start autofill again.",
  };
}

export async function prepareIcims(tabId, ctx) {
  if (tabId == null) return;
  const host = await tabHost(tabId);
  if (!host) return;
  const userId = state.user && state.user.user_id;

  const profile = await icimsProfile(ctx);
  const contact = (profile && profile.contact) || {};
  const address = (profile && profile.address) || {};

  // Address block, time zone and required work-experience locations, from the
  // confirmed profile (iCIMS' resume parser leaves Address and Zip empty).
  try {
    const prep = await tabSend(tabId, {
      type: "AF_ICIMS_PROFILE_PREP",
      address,
      work: (profile && profile.workExperience) || [],
    });
    if (prep && prep.ok) debugLog("[autofill] iCIMS profile prep:", prep);
  } catch {
    /* no profile block on this step */
  }

  try {
    const phoneRes = await tabSend(tabId, {
      type: "AF_ICIMS_PHONE",
      phone: contact.phone || "",
      countryCode: contact.phoneCountryCode || "",
      country: address.country || "",
    });
    if (phoneRes && phoneRes.ok) {
      debugLog("[autofill] iCIMS phone prep:", phoneRes);
      // The dial-code dropdown is required; if neither the profile nor the
      // widget search could resolve it, iCIMS rejects the whole phone block on
      // submit, so say so instead of letting it fail silently.
      if (phoneRes.codePresent && !phoneRes.code) {
        ctx.needsUser.push({
          cid: "icims-phone-country-code",
          label: "Phones - Phone Country Code",
          reason: "Pick your dialing code - iCIMS rejects the phone block without it.",
        });
      }
    }
  } catch {
    /* no phone block on this page */
  }
  await delay(200);

  // The login is the candidate's email (the field is autocomplete="username"),
  // so it matches the Email field the LLM pass writes.
  let login = contact.email || "";
  if (!login) {
    const cached = state.cache && state.cache.profile;
    login = (cached && cached.email) || (state.user && state.user.email) || "";
  }

  let creds = null;
  try {
    creds = await storage.getAtsCredential(userId, host);
  } catch {
    creds = null;
  }
  if (!creds) {
    creds = { login, password: await portalPasswordForNewAccount() };
  } else if (login && !creds.login) {
    creds = { ...creds, login };
  }

  let res = null;
  try {
    res = await tabSend(tabId, { type: "AF_ICIMS_CREDENTIALS", login: creds.login, password: creds.password });
  } catch {
    res = null;
  }
  await delay(200);
  // Nothing written means this page has no "Create a login" block (or the
  // candidate is already signed in), so there is no account to remember.
  if (!res || !res.ok || !(res.login || res.password)) return;

  try {
    await storage.saveAtsCredential(userId, host, creds);
  } catch {
    /* storage is best-effort; the password is still shown below */
  }
  if (!ctx.needsUser.some((x) => x.cid === "icims-credentials")) {
    ctx.needsUser.push({
      cid: "icims-credentials",
      label: `${host} account password`,
      reason: `Save this in your password manager - iCIMS created an account for you. Login: ${creds.login || "(see the form)"} / Password: ${creds.password}`,
    });
  }
}

// RecruiterFlow: add a repeating Experience/Education row per profile entry
// (Workday-style) and fill Company/Title/School/Degree/dates + Country
// deterministically, and tick the required consent box, BEFORE the generic fill.
// Filled controls then report filled, so the LLM pass skips them. Best-effort:
// a fetch failure just lets the generic pass handle whatever it can.
export async function prepareRecruiterFlow(tabId) {
  if (!state.job || !state.job.job_id || tabId == null) return;  let experience = [];
  let education = [];
  let country = "";
  try {
    const profile = await getAutofillProfile(state.job.job_id);
    if (Array.isArray(profile.workExperience)) {
      experience = profile.workExperience.map((w) => ({
        company: (w && w.company) || "",
        title: (w && w.title) || "",
        start: (w && w.startMMYYYY) || "",
        end: (w && w.endMMYYYY) || "",
        current: !!(w && w.current),
      }));
    }
    if (Array.isArray(profile.education)) {
      education = profile.education.map((e) => ({
        school: (e && (e.school || e.university_name)) || "",
        degree: (e && e.degree) || "",
        start: (e && e.startMMYYYY) || "",
        end: (e && e.endMMYYYY) || "",
      }));
    }
    country = (profile && profile.address && profile.address.country) || "";
  } catch {
    experience = [];
    education = [];
    country = "";
  }
  await tabSend(tabId, { type: "AF_RF_PREP", experience, education, country });
  // Let newly mounted rows / committed selections settle before extraction.
  await delay(500);
}

// SmartRecruiters: add + Save a repeating Experience/Education entry per profile
// entry (Workday-style: Add -> fill -> Save) and tick the required consent box,
// BEFORE the generic fill. The repeating subtrees are excluded from generic
// detection, so the prep owns them; personal info / resume are left to the LLM
// pass. Best-effort: a fetch failure just lets the generic pass handle the rest.
export async function prepareSmartRecruiters(tabId) {
  if (!state.job || !state.job.job_id || tabId == null) return;  let experience = [];
  let education = [];
  let home = null;
  try {
    const profile = await getAutofillProfile(state.job.job_id);
    const addr = (profile && profile.address) || {};
    home = {
      city: addr.city || "",
      state: addr.state || "",
      country: addr.country || "",
      postalCode: addr.postalCode || addr.postal_code || "",
    };
    if (Array.isArray(profile.workExperience)) {
      experience = profile.workExperience.map((w) => ({
        company: (w && w.company) || "",
        title: (w && w.title) || "",
        location: (w && w.location) || "",
        description: (w && w.description) || "",
        start: (w && w.startMMYYYY) || "",
        end: (w && w.endMMYYYY) || "",
        current: !!(w && w.current),
      }));
    }
    if (Array.isArray(profile.education)) {
      education = profile.education.map((e) => ({
        school: (e && (e.school || e.university_name)) || "",
        degree: (e && e.degree) || "",
        major: (e && e.fieldOfStudy) || "",
        description: (e && e.description) || "",
        start: (e && e.startMMYYYY) || "",
        end: (e && e.endMMYYYY) || "",
      }));
    }
  } catch {
    experience = [];
    education = [];
  }
  await tabSend(tabId, { type: "AF_SR_PREP", experience, education, home });
  // Repeating rows mount + save asynchronously; let the form settle before extract.
  await delay(600);
}

// Workable: add + Update a repeating Education/Experience entry per profile
// entry BEFORE the generic fill. Repeating subtrees are excluded from generic
// detection; personal info / summary / cover letter go to the LLM pass.
export async function prepareWorkable(tabId) {
  if (!state.job || !state.job.job_id || tabId == null) return;  let experience = [];
  let education = [];
  let address = {};
  let eeo = {};
  try {
    const profile = await getAutofillProfile(state.job.job_id);
    address = (profile && profile.address) || {};
    eeo = (profile && profile.eeo) || {};
    if (Array.isArray(profile.workExperience)) {
      experience = profile.workExperience.map((w) => ({
        company: (w && w.company) || "",
        title: (w && w.title) || "",
        // Profile WorkExperienceBlock has no industry field, always "" unless
        // a future API adds it. Logged in content script when skipped.
        industry: (w && w.industry) || "",
        description: (w && w.description) || "",
        start: (w && w.startMMYYYY) || "",
        end: (w && w.endMMYYYY) || "",
        current: !!(w && w.current),
      }));
    }
    if (Array.isArray(profile.education)) {
      education = profile.education.map((e) => ({
        school: (e && (e.school || e.university_name)) || "",
        degree: (e && e.degree) || "",
        field_of_study: (e && e.fieldOfStudy) || "",
        start: (e && e.startMMYYYY) || "",
        end: (e && e.endMMYYYY) || "",
      }));
    }
  } catch {
    experience = [];
    education = [];
    address = {};
    eeo = {};
  }
  try {
    debugLog("[autofill] prepareWorkable payload", {
      exp: experience.length,
      edu: education.length,
      address: {
        city: address.city || "",
        state: address.state || "",
        country: address.country || "",
      },
      expDates: experience.map((w, i) => ({
        i,
        title: w.title,
        start: w.start,
        end: w.end,
        current: w.current,
        industry: w.industry,
      })),
      sponsorship: eeo.sponsorship,
    });
  } catch {}
  await tabSend(tabId, { type: "AF_WB_PREP", experience, education, address });
  await delay(600);
}

// Fill a cover-letter textarea with the AI-generated cover letter body (the same
// text used to build the cover letter DOCX), so platforms that take a pasted
// cover letter get it verbatim instead of an LLM re-write. No-op when no cover
// letter was generated for this job. Runs before extraction so the filled
// textarea reports filled and the LLM pass skips it.
export async function prepareCoverLetter(tabId) {
  if (!state.job || !state.job.job_id || tabId == null) return;  let text = "";
  try {
    const profile = await getAutofillProfile(state.job.job_id);
    text = (profile && profile.coverLetter) || "";
  } catch {
    text = "";
  }
  if (!text) return;
  await tabSend(tabId, { type: "AF_FILL_COVER_LETTER", text });
  await delay(200);
}

// ── Dayforce (jobs.dayforcehcm.com) ─────────────────────────────────────────
// The candidate portal is one tab (frame 0) that moves Candidate Info -> Questionnaire n of N -> Submit without
// reloading. content/engine/dayforce.js reads and drives each step; this side orders them like a candidate does:
// apply without an account, import the resume first (Dayforce fills the form from it), fill, Next, and on the last
// step tick the Candidate Acknowledgement. Submit stays the candidate's.

export async function dayforceStage(tabId) {
  if (tabId == null) return null;
  const r = await tabSend(tabId, { type: "AF_DF_STAGE" }, 0);
  return r && r.ok ? r : null;
}

// Before the first fill: the guest application, the resume import, work hours and the phone dialing code.
export async function prepareDayforce(tabId, eng, ctx) {
  let st = await dayforceStage(tabId);
  if (!st && eng) {
    // The tab was reloaded since the scripts went in.
    await reinjectEngine(tabId, eng);
    st = await dayforceStage(tabId);
  }
  if (!st) return { blocked: "Could not read the Dayforce application on this page. Reload it, then start autofill again." };
  if (st.stage.kind === "account-choice") {
    setAutofill({ runStatus: "Choosing Apply without an Account…" });
    const g = await tabSend(tabId, { type: "AF_DF_GUEST" }, 0);
    if (!g || !g.ok) return { blocked: 'Click "Apply without an Account" on the page, then start autofill again.' };
    st = await dayforceStage(tabId);
  }
  if (!st || st.stage.kind !== "candidate") return { stage: st && st.stage };

  const profile = await icimsProfile(ctx);
  const country = ((profile && profile.address && profile.address.country) || "").trim() || "United States";

  if (!st.imported && state.job && state.job.job_id) {
    setAutofill({ runStatus: "Importing your resume into Dayforce…" });
    const file = await fetchRoleFile(state.job.job_id, "resume", ".pdf,.doc,.docx", {});
    if (!file) {
      ctx.needsUser.push({
        cid: "dayforce-resume",
        label: "Resume",
        reason: "No resume is ready for this job. Click Import Resume on the page and choose your resume.",
      });
    } else {
      const imp = await tabSend(tabId, { type: "AF_DF_IMPORT", file: { name: file.filename, type: file.mime, b64: file.base64 }, timeoutMs: 60000 }, 0);
      debugLog("[autofill] Dayforce resume import:", imp);
      if (!imp || !imp.ok) {
        ctx.needsUser.push({
          cid: "dayforce-resume",
          label: "Resume",
          reason: (imp && imp.error) || "The resume import did not finish. Check the Resume Upload section on the page.",
        });
      }
    }
  }

  setAutofill({ runStatus: "Setting work hours and phone…" });
  const prep = await tabSend(tabId, { type: "AF_DF_PREP", country }, 0);
  debugLog("[autofill] Dayforce prep:", prep);
  ctx.dayforceCountry = country;
  return { stage: st.stage };
}

// After a fill: every phone that has a number gets its dialing code (the number alone is "invalid").
export async function dayforcePhones(tabId, ctx) {
  try {
    await tabSend(tabId, { type: "AF_DF_PHONES", country: (ctx && ctx.dayforceCountry) || "United States" }, 0);
  } catch {
    /* not on Candidate Info */
  }
}

export async function dayforceNext(tabId) {
  const r = await tabSend(tabId, { type: "AF_DF_NEXT", timeoutMs: 20000 }, 0);
  return r && r.ok ? r : { advanced: false, errors: [] };
}

export async function dayforceAcknowledge(tabId) {
  const r = await tabSend(tabId, { type: "AF_DF_ACK" }, 0);
  return r && r.ok ? r : { ok: false };
}

// ── ADP Workforce Now (workforcenow.adp.com) ─────────────────────────────────
// The candidate flow, ordered like a candidate does it: Apply, "Consent & Continue", "Tell us about yourself"
// (name, email, mobile) and Continue, the verification code sent to the email and read from the connected inbox,
// then the "Applying for ..." wizard (filled step by step by the run) up to Self-Attest.

// ADP loads a new page at some steps (Verify goes to postLogin.html), which drops the engine scripts: when the page
// does not answer, wait for it to finish loading, inject the engine again and ask once more.
export async function adpStage(tabId) {
  if (tabId == null) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await tabSend(tabId, { type: "AF_ADP_STAGE" }, 0).catch(() => null);
    if (r && r.ok) return r.stage;
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return null;
      if (tab.status === "complete") break;
      await delay(400);
    }
    await reinjectEngine(tabId, { scripts: "greenhouse" });
    await delay(attempt === 0 ? 800 : 2000);
  }
  return null;
}


// "+<country code><number>" for ADP's mobile box: a stored "+1 253-220-9979" or "2532209979" with code 1 both
// become "+12532209979" (never the code twice).
export function adpPhone(phone, countryCode) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";
  const cc = String(countryCode || "").replace(/\D/g, "");
  if (cc && !(digits.startsWith(cc) && digits.length > 10)) digits = cc + digits;
  else if (!cc && digits.length === 10) digits = "1" + digits;
  return "+" + digits;
}

// Walk the gates until the wizard (or the attestation) is open. Returns { stage } or { blocked }.
export async function prepareAdp(tabId, eng, ctx) {
  let st = await adpStage(tabId);
  if (!st && eng) {
    await reinjectEngine(tabId, eng);
    st = await adpStage(tabId);
  }
  if (!st) return { blocked: "Could not read the ADP application on this page. Reload it, then start autofill again." };
  const profile = await icimsProfile(ctx);
  const name = (profile && profile.name) || {};
  const contact = (profile && profile.contact) || {};
  const company = (state.job && state.job.company) || "";
  let sentAt = 0;
  let challengeAsked = false;
  for (let hop = 0; hop < 12; hop++) {
    st = (await adpStage(tabId)) || st;
    if (st.kind === "wizard" || st.kind === "attest" || st.kind === "submitted") return { stage: st };
    if (st.kind === "gone") return { blocked: "This job posting is no longer available (expired, filled or removed)." };
    if (st.challenge) {
      if (!challengeAsked) setAutofill({ runStatus: "ADP shows a quick check (reCAPTCHA). Complete it on the page and autofill continues." });
      challengeAsked = true;
      await delay(2000);
      continue;
    }
    if (st.kind === "posting") {
      setAutofill({ runStatus: "Opening the application…" });
      await tabSend(tabId, { type: "AF_ADP_APPLY" }, 0);
    } else if (st.kind === "consent") {
      setAutofill({ runStatus: "Accepting the privacy notice…" });
      await tabSend(tabId, { type: "AF_ADP_CONSENT" }, 0);
    } else if (st.kind === "login") {
      setAutofill({ runStatus: "Entering your name, email and mobile…" });
      const phone = adpPhone(contact.phone, contact.phoneCountryCode);
      const r = await tabSend(tabId, {
        type: "AF_ADP_LOGIN",
        person: { firstName: name.first || "", lastName: name.last || "", email: contact.email || "", phone },
      }, 0);
      if (!r || !r.ok) return { blocked: (r && r.error) || "Could not fill ADP's sign-in details. Fill them on the page, click Continue, then start autofill again." };
    } else if (st.kind === "otp-method") {
      setAutofill({ runStatus: "Asking ADP to email the verification code…" });
      sentAt = Date.now();
      const r = await tabSend(tabId, { type: "AF_ADP_SEND_CODE", email: contact.email || "" }, 0);
      if (!r || !r.ok) return { blocked: (r && r.error) || "Choose your email on the page and click Send, then start autofill again." };
      if (r.sentAt) sentAt = r.sentAt; // the moment Send was clicked, from the page
    } else if (st.kind === "otp-code") {
      const res = await enterAdpCode(tabId, company, sentAt || Date.now() - 120_000);
      if (res.blocked) return res;
    } else {
      await delay(1500);
    }
  }
  st = await adpStage(tabId);
  if (st && (st.kind === "wizard" || st.kind === "attest")) return { stage: st };
  // Say what ADP itself objects to ("Invalid Mobile Number."), not just that it did not move on.
  const errs = ((st && st.errors) || []).filter(Boolean).slice(0, 3);
  if (errs.length) return { blocked: `ADP did not accept the details: ${errs.join("; ")} Fix it on the page (or in your NAO profile), then start autofill again.` };
  return { blocked: "ADP did not open the application. Finish the step on the page, then start autofill again." };
}

// The code ADP emailed, from the connected inbox; the candidate types it when the inbox is not connected.
// ADP's code email never names the employer, so parallel ADP applications are told apart by time: each one
// registers its Send click (claim = job + Send time) and the server hands out ADP's emails first-come-first-served,
// each to the first application still waiting that clicked Send before the email arrived.
const ADP_INBOX_CHECK_MS = 30_000;
const ADP_INBOX_CHECKS = 2;

async function enterAdpCode(tabId, company, sentAtMs) {
  let sentAt = sentAtMs;
  let resent = false;
  const tried = [];
  // Emails take a while to arrive: check 30 s after Send and once more 30 s later (a code typed on the page in the
  // meantime counts too). ADP failing on its side ("Unexpected system error... try again") gets one more Verify with
  // the same code, then one new code (Resend Code). Still nothing: the candidate enters it.
  for (let check = 1; check <= ADP_INBOX_CHECKS; check++) {
    const since = Math.floor(sentAt / 1000) - 5; // only mail sent after Send
    const claim = `${(state.job && state.job.job_id) || "job"}:${Math.round(sentAt)}`;
    setAutofill({ runStatus: `Waiting for ADP's verification code in your email (check ${check} of ${ADP_INBOX_CHECKS} in 30 s)…` });
    const due = Math.max(sentAt + check * ADP_INBOX_CHECK_MS, Date.now() + (check === 1 ? 0 : ADP_INBOX_CHECK_MS));
    while (Date.now() < due) {
      const st = await adpStage(tabId);
      if (st && st.kind !== "otp-code") return { ok: true }; // the candidate entered it
      await delay(Math.min(2000, Math.max(0, due - Date.now())));
    }
    let res = null;
    try {
      res = await api.getVerificationCode({ since, sender: "adp.com", claim, sentAt: sentAt / 1000, exclude: tried });
    } catch {
      res = null;
    }
    if (res && res.connected === false) break;
    if (!(res && res.code)) continue;
    tried.push(res.code);
    setAutofill({ runStatus: `Entering the code from ${res.from || "your email"}…` });
    let r = await tabSend(tabId, { type: "AF_ADP_ENTER_CODE", code: res.code }, 0).catch(() => null);
    if (r && r.ok) return { ok: true };
    // Verify loads a new page, so the answer is often lost: the page itself says whether the code went through.
    let after = await adpStage(tabId);
    if (after && after.kind !== "otp-code") return { ok: true };
    if (r && r.retryable) {
      setAutofill({ runStatus: `ADP says: ${r.error} Trying Verify again…` });
      await delay(3000);
      r = await tabSend(tabId, { type: "AF_ADP_ENTER_CODE", code: res.code }, 0).catch(() => null);
      if (r && r.ok) return { ok: true };
      after = await adpStage(tabId);
      if (after && after.kind !== "otp-code") return { ok: true };
    }
    if (!resent) {
      // A new code: ADP voids the old one, and the claim restarts from the new Send.
      const rs = await tabSend(tabId, { type: "AF_ADP_RESEND_CODE" }, 0).catch(() => null);
      if (rs && rs.ok) {
        resent = true;
        sentAt = rs.sentAt || Date.now();
        check = 0;
        setAutofill({ runStatus: `ADP did not take the code${r && r.error ? ` (${r.error})` : ""}. Asked ADP for a new one…` });
        continue;
      }
    }
    setAutofill({ runStatus: `That code was not accepted${r && r.error ? `: ${r.error}` : ""}…` });
  }
  // No inbox (or no code): the candidate enters it; continue as soon as the page moves on.
  setAutofill({ runStatus: "Enter the verification code from your email on the page. Autofill continues after Verify." });
  const end = Date.now() + 180_000;
  while (Date.now() < end) {
    const st = await adpStage(tabId);
    if (st && st.kind !== "otp-code") return { ok: true };
    await delay(2000);
  }
  return { blocked: "Enter the verification code ADP emailed you and click Verify, then start autofill again. Connect your inbox in NAO to have this done for you." };
}

/** ADP's own State / Country dropdowns, from the profile address, before a step is filled. */
export async function adpDropdowns(tabId, ctx) {
  try {
    const profile = await icimsProfile(ctx);
    const a = (profile && profile.address) || {};
    if (!a.state && !a.country) return;
    await tabSend(tabId, { type: "AF_ADP_DROPDOWNS", address: { state: a.state || "", country: a.country || "" } }, 0);
  } catch {
    /* the step's other fields still fill */
  }
}

export async function adpNext(tabId) {
  const r = await tabSend(tabId, { type: "AF_ADP_NEXT", timeoutMs: 25000 }, 0);
  return r && r.ok ? r : { advanced: false, errors: [] };
}

export async function adpAttest(tabId, ctx) {
  const profile = await icimsProfile(ctx);
  const name = (profile && profile.name) || {};
  const fullName = [name.first, name.middle, name.last].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  const r = await tabSend(tabId, { type: "AF_ADP_ATTEST", fullName }, 0);
  return r || { ok: false };
}

// ── Oracle Recruiting Cloud (*.oraclecloud.com/hcmUI/CandidateExperience) ─────
// Apply Now, the email gate ("You don't need to have an account": email, terms, Next), "Confirm Your Identity" with
// the code from the connected inbox (a returning, already-verified browser skips it), then the sections, each filled
// by the run: the resume is imported first, every field is rewritten from the profile (Oracle's parse is unreliable),
// education / experience entries are edited and added to match the resume, and the e-signature gets the full name.

export async function oracleStage(tabId) {
  if (tabId == null) return null;
  const r = await tabSend(tabId, { type: "AF_ORC_STAGE" }, 0);
  return r && r.ok ? r.stage : null;
}

const ORACLE_CODE_WAIT_MS = 150_000;
const CHALLENGE_WAIT_MS = 180_000;

// A captcha the site put up: ask the candidate to complete it and go on once it is gone (never solved for them).
async function waitOutChallenge(readStage, site) {
  setAutofill({ runStatus: `${site} shows a quick check (a puzzle). Complete it on the page and autofill continues.` });
  const end = Date.now() + CHALLENGE_WAIT_MS;
  while (Date.now() < end) {
    await delay(1500);
    const st = await readStage();
    if (st && !st.challenge) {
      setAutofill({ runStatus: null });
      return st;
    }
  }
  return null;
}

export async function prepareOracle(tabId, eng, ctx) {
  let st = await oracleStage(tabId);
  if (!st && eng) {
    await reinjectEngine(tabId, eng);
    st = await oracleStage(tabId);
  }
  if (!st) return { blocked: "Could not read the Oracle application on this page. Reload it, then start autofill again." };
  const profile = await icimsProfile(ctx);
  const email = ((profile && profile.contact && profile.contact.email) || "").trim();
  const company = (state.job && state.job.company) || "";
  let sentAt = 0;
  for (let hop = 0; hop < 10; hop++) {
    st = (await oracleStage(tabId)) || st;
    if (st.challenge) {
      const solved = await waitOutChallenge(() => oracleStage(tabId), "Oracle");
      if (!solved) return { blocked: "Oracle is showing a quick check (a puzzle). Complete it on the page, then start autofill again." };
      st = solved;
      if (sentAt) sentAt = Date.now();
    }
    if (st.kind === "flow" || st.kind === "submitted") return { stage: st };
    if (st.kind === "already-applied") return { blocked: "You already applied for this job (Oracle says so on the page)." };
    if (st.kind === "gone") return { blocked: "This job posting is no longer available (expired, filled or removed)." };
    if (st.kind === "email-link") {
      return { blocked: "Oracle emailed a link to confirm your identity. Open it from your inbox, then start autofill again on the application." };
    }
    if (st.kind === "posting") {
      setAutofill({ runStatus: "Opening the application…" });
      await tabSend(tabId, { type: "AF_ORC_APPLY" }, 0);
    } else if (st.kind === "email") {
      if (!email) return { blocked: "Add your email to your NAO profile, then start autofill again." };
      setAutofill({ runStatus: "Entering your email and accepting the terms…" });
      sentAt = Date.now();
      const r = await tabSend(tabId, { type: "AF_ORC_EMAIL", email }, 0);
      debugLog("[autofill] Oracle email gate:", r);
      if (!r || !r.ok) {
        const now = await oracleStage(tabId);
        if (now && now.challenge) continue; // the check opened after Next: wait it out at the top of the loop
        const errs = (r && r.stage && r.stage.errors) || [];
        if (r && r.error) return { blocked: r.error };
        if (errs.length) return { blocked: `Oracle did not accept the email step: "${errs[0]}" Click Next on the page (or try again in a few minutes), then start autofill again.` };
        return { blocked: 'Enter your email, tick "I agree with the terms and conditions" and click Next, then start autofill again.' };
      }
    } else if (st.kind === "pin") {
      const res = await enterOracleCode(tabId, company, sentAt || Date.now() - 120_000);
      if (res.blocked) return res;
    } else {
      await delay(1500);
    }
  }
  st = await oracleStage(tabId);
  if (st && (st.kind === "flow" || st.kind === "submitted")) return { stage: st };
  return { blocked: "Oracle did not open the application form. Finish the step on the page, then start autofill again." };
}

// "Confirm Your Identity": the code Oracle emailed, from the connected inbox; the candidate types it otherwise.
async function enterOracleCode(tabId, company, sentAtMs) {
  const since = Math.floor(sentAtMs / 1000) - 5;
  const tried = [];
  const started = Date.now();
  setAutofill({ runStatus: "Waiting for the verification code in your email…" });
  while (Date.now() - started < ORACLE_CODE_WAIT_MS) {
    let res = null;
    try {
      res = await api.getVerificationCode({ since, company: company || undefined, exclude: tried });
    } catch {
      res = null;
    }
    if (res && res.connected === false) break;
    if (res && res.code) {
      tried.push(res.code);
      setAutofill({ runStatus: `Entering the code from ${res.from || "your email"}…` });
      const r = await tabSend(tabId, { type: "AF_ORC_PIN", code: res.code }, 0);
      debugLog("[autofill] Oracle code:", r);
      if (r && r.ok) return { ok: true };
      setAutofill({ runStatus: "That code was not accepted, waiting for a newer one…" });
    }
    const st = await oracleStage(tabId);
    if (st && st.kind !== "pin") return { ok: true }; // the candidate entered it
    await delay(4000);
  }
  setAutofill({ runStatus: "Enter the verification code from your email on the page. Autofill continues after Verify." });
  const end = Date.now() + 180_000;
  while (Date.now() < end) {
    const st = await oracleStage(tabId);
    if (st && st.kind !== "pin") return { ok: true };
    await delay(2000);
  }
  return { blocked: "Enter the verification code Oracle emailed you and click Verify, then start autofill again. Connect your inbox in NAO to have this done for you." };
}

// The resume goes in first: Oracle parses it into the blocks below, which the run then corrects.
export async function importOracleResume(tabId, st, ctx) {
  if (!st || !st.importAvailable || st.imported || ctx.oracleImportTried) return { skipped: true };
  ctx.oracleImportTried = true;
  if (!state.job || !state.job.job_id) return { skipped: true };
  setAutofill({ runStatus: "Importing your resume into Oracle…" });
  const file = await fetchRoleFile(state.job.job_id, "resume", ".pdf,.doc,.docx", {});
  if (!file) {
    ctx.needsUser.push({ cid: "oracle-resume", label: "Resume", reason: "No resume is ready for this job. Upload your resume under Import your profile on the page." });
    return { ok: false };
  }
  const r = await tabSend(tabId, { type: "AF_ORC_IMPORT", file: { name: file.filename, type: file.mime, b64: file.base64 }, timeoutMs: 90000 }, 0);
  debugLog("[autofill] Oracle resume import:", r);
  if (!r || !r.ok) {
    ctx.needsUser.push({ cid: "oracle-resume-import", label: "Resume import", reason: (r && r.error) || "The resume import did not finish. Your details are still filled from your profile." });
  }
  return r || { ok: false };
}

// Phone (dialing code + national number) for Oracle: a stored "+1 253-220-9979" or "2532209979" with code 1 both
// become { countryCode: "1", national: "2532209979" }.
export function oraclePhone(phone, countryCode) {
  let national = String(phone || "").replace(/\D/g, "");
  let cc = String(countryCode || "").replace(/\D/g, "");
  if (!cc) cc = "1";
  if (national.length > 10 && national.startsWith(cc)) national = national.slice(cc.length);
  return { countryCode: cc, national };
}

// Phone and address, written from the profile before the generic fill reads the page (the parsed values are often
// wrong, e.g. a phone split into "(532) 209-9792" and "1 20-9979" in Address Line 1).
export async function prepareOracleContact(tabId, ctx) {
  const profile = await icimsProfile(ctx);
  if (!profile) return;
  const contact = profile.contact || {};
  const addr = profile.address || {};
  const country = (addr.country || "").trim() || "United States";
  const phone = oraclePhone(contact.phone, contact.phoneCountryCode);
  if (phone.national) {
    setAutofill({ runStatus: "Writing your phone number…" });
    const r = await tabSend(tabId, { type: "AF_ORC_PHONE", phone: { ...phone, country } }, 0);
    debugLog("[autofill] Oracle phone:", r);
  }
  if (addr.line1 || addr.city || addr.postalCode) {
    setAutofill({ runStatus: "Writing your address…" });
    const r = await tabSend(tabId, {
      type: "AF_ORC_ADDRESS",
      address: { country, line1: addr.line1 || "", line2: addr.line2 || "", city: addr.city || "", state: addr.state || "", postalCode: addr.postalCode || "" },
    }, 0);
    debugLog("[autofill] Oracle address:", r);
  }
}

const STOP_WORDS = new Set(["of", "the", "and", "at", "in", "inc", "llc", "ltd", "corp", "unnamed", "major", "job", "title"]);
const words = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));

function overlap(a, b) {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}

// How well a parsed tile matches a resume entry (0 = unrelated).
export function oracleTileScore(kind, tile, entry) {
  const text = `${tile.title || ""} ${tile.subtitle || ""}`;
  const year = String(entry.startMMYYYY || entry.endMMYYYY || "").slice(-4);
  const yearHit = year && text.includes(year) ? 0.3 : 0;
  if (kind === "experience") return 2 * overlap(text, entry.company) + 1.5 * overlap(tile.title, entry.title) + yearHit;
  return 2 * overlap(text, entry.school) + overlap(tile.title, `${entry.fieldOfStudy || ""} ${entry.degree || ""}`) + yearHit;
}

// Pair the not-yet-handled tiles with the not-yet-written entries (best pairs first). Tiles nothing matched take the
// remaining entries (a garbled parse is still an entry slot); tiles left over are removed; entries left over are added.
export function oraclePlanTiles(kind, tiles, entries) {
  const pairs = [];
  tiles.forEach((t, ti) => entries.forEach((e, ei) => pairs.push({ ti, ei, s: oracleTileScore(kind, t, e) })));
  pairs.sort((a, b) => b.s - a.s || a.ti - b.ti || a.ei - b.ei);
  const tileTo = new Map();
  const used = new Set();
  for (const p of pairs) {
    if (p.s <= 0 || tileTo.has(p.ti) || used.has(p.ei)) continue;
    tileTo.set(p.ti, p.ei);
    used.add(p.ei);
  }
  const freeEntries = entries.map((_, i) => i).filter((i) => !used.has(i));
  const edits = [];
  const deletes = [];
  tiles.forEach((_, ti) => {
    if (tileTo.has(ti)) edits.push({ tile: ti, entry: tileTo.get(ti) });
    else if (freeEntries.length) edits.push({ tile: ti, entry: freeEntries.shift() });
    else deletes.push(ti);
  });
  return { edits, deletes, adds: freeEntries };
}

const ORACLE_ITEM_KINDS = { education: "education", experience: "workExperience" };

// Education and Experience: edit every entry Oracle parsed so it says exactly what the resume says, remove entries the
// resume does not have, and add the ones the parse skipped (it often keeps only the two latest jobs).
export async function oracleProfileItems(tabId, ctx) {
  const profile = await icimsProfile(ctx);
  if (!profile) return;
  const country = ((profile.address && profile.address.country) || "").trim() || "United States";
  const fallbackCity = (profile.address && profile.address.city) || "";
  const fallbackState = (profile.address && profile.address.state) || "";
  const list = async () => {
    const r = await tabSend(tabId, { type: "AF_ORC_ITEMS" }, 0);
    return (r && r.ok && r.blocks) || [];
  };
  let blocks = await list();
  for (let b = 0; b < blocks.length; b++) {
    const kind = blocks[b].kind;
    const key = ORACLE_ITEM_KINDS[kind];
    if (!key) continue;
    const all = (Array.isArray(profile[key]) ? profile[key] : []).filter((e) => e && (kind === "education" ? e.school : e.company || e.title));
    if (!all.length) continue;
    const label = kind === "education" ? "Education" : "Experience";
    if (blocks[b].editing) await tabSend(tabId, { type: "AF_ORC_ITEM_CANCEL", block: b }, 0);
    const written = new Set();
    const report = (entry, why) => {
      const name = kind === "education" ? entry.school : `${entry.title || ""} at ${entry.company || ""}`;
      ctx.needsUser.push({ cid: `oracle-${kind}:${name}`, label: `${label}: ${name}`.slice(0, 90), reason: why });
    };
    const writeOpen = async (entry) => {
      const fill = await tabSend(tabId, { type: "AF_ORC_ITEM_FILL", block: b, kind, entry, opts: { country, fallbackCity, fallbackState } }, 0);
      debugLog(`[autofill] Oracle ${kind} fill:`, fill);
      const saved = await tabSend(tabId, { type: "AF_ORC_ITEM_SAVE", block: b }, 0);
      debugLog(`[autofill] Oracle ${kind} save:`, saved);
      if (saved && saved.ok) return true;
      await tabSend(tabId, { type: "AF_ORC_ITEM_CANCEL", block: b }, 0);
      report(entry, `Oracle would not save this entry: ${((saved && saved.errors) || []).slice(0, 3).join("; ") || "check its fields"}. Fix it on the page.`);
      return false;
    };
    // Edits and removals, one tile at a time (positions move after each save or removal).
    for (let guard = 0; guard < 30; guard++) {
      blocks = await list();
      const blk = blocks[b];
      if (!blk || blk.kind !== kind) break;
      const pending = blk.tiles.map((t, i) => ({ ...t, i })).filter((t) => !t.done && !t.readOnly);
      if (!pending.length) break;
      const remaining = all.map((e, i) => ({ e, i })).filter((x) => !written.has(x.i));
      const plan = oraclePlanTiles(kind, pending, remaining.map((x) => x.e));
      if (plan.edits.length) {
        const step = plan.edits[0];
        const tile = pending[step.tile];
        const target = remaining[step.entry];
        setAutofill({ runStatus: `Correcting ${label.toLowerCase()}: ${(kind === "education" ? target.e.school : target.e.company) || tile.title}…` });
        written.add(target.i);
        const open = await tabSend(tabId, { type: "AF_ORC_ITEM_OPEN", block: b, tile: tile.i }, 0);
        if (!open || !open.ok) {
          report(target.e, (open && open.error) || "This entry could not be opened.");
          continue;
        }
        await writeOpen(target.e);
      } else if (plan.deletes.length) {
        const tile = pending[plan.deletes[0]];
        setAutofill({ runStatus: `Removing a ${label.toLowerCase()} entry your resume does not have…` });
        const del = await tabSend(tabId, { type: "AF_ORC_ITEM_DELETE", block: b, tile: tile.i }, 0);
        debugLog(`[autofill] Oracle ${kind} delete:`, tile.title, del);
        if (!del || !del.ok) break;
      } else break;
    }
    // Entries the parse skipped.
    for (let i = 0; i < all.length; i++) {
      if (written.has(i)) continue;
      const entry = all[i];
      written.add(i);
      setAutofill({ runStatus: `Adding ${label.toLowerCase()}: ${(kind === "education" ? entry.school : entry.company) || ""}…` });
      const add = await tabSend(tabId, { type: "AF_ORC_ITEM_ADD", block: b }, 0);
      if (!add || !add.ok) {
        report(entry, (add && add.error) || "Oracle did not open a new entry. Add it on the page.");
        continue;
      }
      await writeOpen(entry);
    }
    blocks = await list();
  }
}

// Currency Code and Pay Frequency appear (required) once a salary is entered; fill whichever the answers left empty.
export async function oracleWorkPreferences(tabId, ctx) {
  const profile = await icimsProfile(ctx);
  const country = ((profile && profile.address && profile.address.country) || "").trim() || "United States";
  const r = await tabSend(tabId, { type: "AF_ORC_WORKPREF", country }, 0);
  debugLog("[autofill] Oracle work preferences:", r);
  return r || { ok: false };
}

export async function oracleSign(tabId, ctx) {
  const profile = await icimsProfile(ctx);
  const name = (profile && profile.name) || {};
  const fullName = [name.first, name.middle, name.last].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  const r = await tabSend(tabId, { type: "AF_ORC_SIGN", fullName }, 0);
  return r || { ok: false };
}

export async function oracleNext(tabId) {
  const r = await tabSend(tabId, { type: "AF_ORC_NEXT", timeoutMs: 25000 }, 0);
  return r && r.ok ? r : { advanced: false, errors: [] };
}
