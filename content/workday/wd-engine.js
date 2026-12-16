// Workday engine - step detection + run orchestration.
//
// Workday is a single-page app: the same frame swaps between application steps.
// detectStep() inspects headings + key automation-ids to classify the current
// step, fillCurrent() runs the matching section filler, and runAll() optionally
// auto-advances (clicking Save and Continue / Next) until it reaches Review.
// The final Submit is NEVER clicked by the auto-advance flow itself; it happens
// only when the side panel explicitly sends WD_SUBMIT (user opted into
// auto-submit) → submitApplication(). Namespaced under window.__WD.engine.
(() => {
  // Always (re)install so an updated extension takes effect on the next Start
  // without a manual page reload. engine is a pure namespace re-derived from the
  // (also-reinstalled) steps/dom; it owns no persistent listeners or state.
  const WD = (window.__WD = window.__WD || {});
  const D = WD.dom;
  const S = WD.steps;

  function detectSubmittedPage() {
    try {
      const url = String(location.href || "").toLowerCase();
      if (
        /thank[-_\s]?you|application[-_\s]?submitted|application[-_\s]?received|confirmation|\/thanks\b|\/applied\b/.test(
          url
        )
      ) {
        return true;
      }
      if (
        D.exists(S.AID("applicationSubmitted")) ||
        D.exists(S.AID("submittedPage")) ||
        D.exists(S.AID("thankYouMessage")) ||
        D.exists('[data-automation-id="applicationSubmitted"]') ||
        D.exists('[data-automation-id="submittedPage"]') ||
        D.exists('[data-automation-id="thankYouMessage"]')
      ) {
        return true;
      }
      const title = D.pageHeadingHas
        ? D.pageHeadingHas("Thank You") ||
          D.pageHeadingHas("Application Submitted") ||
          D.pageHeadingHas("You've Submitted") ||
          D.pageHeadingHas("You Have Submitted")
        : false;
      if (title) return true;
      const body = String((document.body && document.body.innerText) || "")
        .slice(0, 5000)
        .toLowerCase();
      if (
        /thank you for (applying|your application)|application (has been |was )?submitted|we('ve| have) received your application|successfully applied|your application is on its way|you('ve| have) successfully submitted/.test(
          body
        )
      ) {
        // Avoid matching review copy that mentions submitting later.
        if (/\breview\b/.test(body) && /\bsubmit\b/.test(body) && /save and continue|application questions|my information/.test(body)) {
          return false;
        }
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  function pageHeadingHas(text) {
    if (D.pageHeadingHas) return D.pageHeadingHas(text);
    return D.headingHas(text);
  }

  function isFinalSubmitControl(el) {
    if (!el) return false;
    const text = D.norm(el.innerText || el.textContent || el.getAttribute("aria-label") || "");
    if (!text) return false;
    // Auto-advance must never click final Submit, that is the user's action
    // (or submit-watch → Complete & Next). Mis-detecting Review as My Info used
    // to click this same footer control and then get stuck.
    if (/^submit$/.test(text)) return true;
    if (/\bsubmit(\s+my)?\s+application\b/.test(text)) return true;
    if (/\bsubmit\s+application\b/.test(text)) return true;
    if (/\bsubmit\b/.test(text) && !/\bsave\b/.test(text) && !/\bcontinue\b/.test(text)) return true;
    return false;
  }

  function footerLooksLikeSubmit() {
    for (const s of [
      S.AID("pageFooterNextButton"),
      S.AID("bottom-navigation-next-button"),
      S.AID("btnNext"),
      S.AID("wizardNextButton"),
    ]) {
      const el = D.q(s);
      if (el && D.isVisible(el) && isFinalSubmitControl(el)) return true;
    }
    return false;
  }

  function logDetectStep(step, extra) {
    try {
      const now = Date.now();
      const last = WD._aaLastDetectLog || { step: null, at: 0 };
      // WD_NEXT polls detectStep many times, only log on change or every ~1.2s.
      if (step === last.step && now - last.at < 1200 && !(extra && extra.force)) return;
      WD._aaLastDetectLog = { step, at: now };
      const firstHeading = D.pageHeadingText ? D.pageHeadingText() : "";
      const aqHeading =
        D.pageHeadingContaining && D.pageHeadingContaining("Application Question");
      if (WD.aa) {
        WD.aa("detectStep", {
          step,
          firstHeading: firstHeading.slice(0, 120),
          aqHeading: aqHeading ? String(aqHeading).slice(0, 120) : "",
          fieldCount: D.qa('[data-automation-id^="formField-"]').filter(D.isVisible).length,
          ...(extra || {}),
        });
      }
    } catch {}
  }

  function detectStep() {
    // Post-submit confirmation must win, leftover progress labels still say
    // "My Information" and used to send auto-advance into a dead end.
    if (detectSubmittedPage()) {
      logDetectStep("submitted");
      return "submitted";
    }

    // Review before My Information: the progress rail often keeps earlier step
    // names visible as headings. A footer labeled Submit is also Review.
    if (
      D.exists(S.AID("applyFlowReviewPage")) ||
      pageHeadingHas("Review") ||
      footerLooksLikeSubmit()
    ) {
      logDetectStep("review");
      return "review";
    }

    // Self Identify (CC-305 disability) is a SEPARATE page from Voluntary
    // Disclosures, but Workday often presents them back-to-back. They MUST have
    // distinct step ids - the auto-advance loop detects "did we move?" by step-id
    // change, so sharing an id makes it think Voluntary→SelfId never happened and
    // skip a dedicated fill pass on Self Identify (leaving Name/Date/box empty).
    //
    // Same class of bug for Application Questions 1 of 2 vs 2 of 2: both headings
    // match "Application Question". Collapsing them to one id made WD_NEXT report
    // advanced=false after a real Save navigation, so auto-advance never started a
    // fresh fill on page 2 (the initial full pass; the panel adds a bounded
    // onlyInvalid recovery pass only when validation stays dirty).
    if (pageHeadingHas("Self Identify") || pageHeadingHas("Self-Identify")) {
      logDetectStep("selfid");
      return "selfid";
    }
    if (pageHeadingHas("Voluntary Disclosure")) {
      logDetectStep("voluntary");
      return "voluntary";
    }
    if (pageHeadingHas("Application Question")) {
      // MUST use the heading that contains "Application Question", not the first
      // page heading (job title). Proven CrowdStrike log: step report stayed
      // "questions" while UI showed "Application Questions 2 of 2".
      const heading =
        (D.pageHeadingContaining && D.pageHeadingContaining("Application Question")) ||
        (D.pageHeadingText && D.pageHeadingText()) ||
        "";
      const m = heading.match(/(\d+)\s+of\s+(\d+)/i);
      const id = m ? `questions_${m[1]}_of_${m[2]}` : "questions";
      logDetectStep(id, {
        force: true,
        heading: String(heading).slice(0, 120),
        matchedNofM: !!(m && m[0]),
        collapsedToQuestions: id === "questions",
      });
      return id;
    }
    if (
      D.exists(S.AID("applyFlowMyExpPage")) ||
      D.exists(S.AID("applyFlowMyExperiencePage")) ||
      pageHeadingHas("My Experience")
    ) {
      logDetectStep("experience");
      return "experience";
    }
    if (D.exists(S.AID("applyFlowMyInfoPage")) || pageHeadingHas("My Information")) {
      logDetectStep("myInfo");
      return "myInfo";
    }
    // Fallback: any page that exposes Workday formField wrappers is fillable,
    // except Create Account / Sign In (formField-email/-password), which the
    // panel handles through gateStep with the saved portal password.
    if (D.exists('[data-automation-id^="formField-"]') && !isAccountPage()) {
      logDetectStep("generic");
      return "generic";
    }
    logDetectStep(null);
    return null;
  }

  // Inspect the current step for Workday validation errors AFTER a commit/flush.
  // Two independent signals: (1) any visible control flagged aria-invalid="true",
  // mapped back to its formField wrapper + label; (2) a visible error summary /
  // alert region (e.g. the "Errors Found" box). Returns { clean, invalidFields,
  // errorCount } so the orchestrator can decide whether to run an LLM recovery
  // pass before clicking "Save and Continue".
  function detectValidation() {
    const invalidFields = [];
    const seen = new Set();
    for (const el of document.querySelectorAll('[aria-invalid="true"]')) {
      if (!D.isVisible(el)) continue;
      const ff = el.closest('[data-automation-id^="formField-"]');
      const key = ff ? ff.getAttribute("data-automation-id") : null;
      const dedupe = key || el;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      invalidFields.push({
        key: key ? key.replace(/^formField-/, "") : null,
        label: ff && S.fieldLabel ? S.fieldLabel(ff) : el.getAttribute("aria-label") || "",
      });
    }
    // Error summary / alert region. Match by role or an error-ish automation-id,
    // and only count it as an error when it actually reads like one.
    const alerts = [...document.querySelectorAll('[role="alert"], [data-automation-id*="error" i], [data-automation-id="errorMessage"]')]
      .filter((n) => D.isVisible(n) && /\b(error|required|must|invalid)\b/i.test(n.textContent || ""));
    // The summary names fields Workday rejected without marking them aria-invalid (a date that shows digits but
    // saved empty): "Error-What is your desired start date?The field ... is required". Map those names back to
    // their fields so the recovery pass refills them instead of giving up.
    const norm = (t) => String(t || "").replace(/\*/g, "").replace(/\s+/g, " ").trim().toLowerCase();
    const named = alerts
      .map((a) => /Error-\s*(.+?)(?:The field\b|$)/i.exec((a.textContent || "").replace(/\s+/g, " ")))
      .filter(Boolean)
      .map((m) => norm(m[1]))
      .filter((t) => t.length > 3);
    if (named.length) {
      for (const ff of document.querySelectorAll('[data-automation-id^="formField-"]')) {
        const key = ff.getAttribute("data-automation-id");
        if (seen.has(key) || !D.isVisible(ff)) continue;
        const label = S.fieldLabel ? S.fieldLabel(ff) : "";
        const l = norm(label);
        if (!l || !named.some((n) => n === l || n.startsWith(l) || l.startsWith(n))) continue;
        seen.add(key);
        invalidFields.push({ key: key.replace(/^formField-/, ""), label });
      }
    }
    const clean = invalidFields.length === 0 && alerts.length === 0;
    const step = detectStep();
    try {
      if (WD.aa) {
        WD.aa("detectValidation", {
          step,
          clean,
          errorCount: invalidFields.length || alerts.length,
          invalidFields: invalidFields.map((f) => ({
            key: f.key,
            labelHead: String(f.label || "").slice(0, 100),
          })),
          alerts: alerts.map((a) => (a.textContent || "").trim().slice(0, 80)),
        });
      }
    } catch {}
    const alertText = alerts.map((a) => (a.textContent || "").replace(/\s+/g, " ").trim()).join(" ").slice(0, 400);
    return { clean, invalidFields, errorCount: invalidFields.length || alerts.length, alertText };
  }

  function aborted() {
    return !!(WD.isAborted && WD.isAborted());
  }

  async function fillCurrent(profile, options) {
    if (aborted()) {
      const err = new Error("WD_ABORTED");
      err.name = "WDAborted";
      throw err;
    }
    const step = detectStep();
    const heading =
      (step &&
        String(step).indexOf("questions") === 0 &&
        D.pageHeadingContaining &&
        D.pageHeadingContaining("Application Question")) ||
      (D.pageHeadingText && D.pageHeadingText()) ||
      "";
    const rep = { step: step || "unknown", filled: [], missed: [], unmatched: [] };
    try {
      if (WD.aa) {
        WD.aa("fillCurrent START", {
          step,
          heading: String(heading).slice(0, 140),
          onlyInvalidCount: options && Array.isArray(options.onlyInvalid) ? options.onlyInvalid.length : 0,
          onlyInvalid: options && options.onlyInvalid
            ? options.onlyInvalid.map((f) => ({
                key: f.key,
                labelHead: String(f.label || "").slice(0, 60),
              }))
            : null,
          newAttempt: !!(options && options.newAttempt),
        });
      }
    } catch {}
    // The generic formField pass handles My Information, Voluntary Disclosures,
    // Application Questions, and any other flat Workday step.
    await S.fillStep(profile, options || {}, rep);
    if (aborted()) return rep;

    // Lazy-mount rescan. Some Workday steps mount required controls AFTER the
    // first control renders. Proven Fiserv 2026-08-07 (skills-idempotent-v22
    // log): Voluntary Disclosures fillStep saw containerCount:1 (only the
    // "acceptTermsAndAgreements" consent checkbox); the required Gender /
    // Ethnicity / Veteran selects mounted a beat later (pre-save detectStep
    // fieldCount:4) so they were NEVER collected → Save rejected with 3
    // required errors (#280). The field-stabilizer had already settled on the
    // checkbox because it was present + stable for the short settle window.
    // fillStep is idempotent (it SKIPs fieldIsFilled controls), so re-run it
    // while required controls remain unfilled and a pass still fills something.
    // Bounded so a genuinely complete step can't loop, and experience keeps its
    // own extras path below.
    if (step !== "experience" && !aborted()) {
      const countUnfilledRequired = () =>
        D.qa('[data-automation-id^="formField-"]')
          .filter(D.isVisible)
          .filter((c) => {
            try {
              return S.isRequired(c) && !S.fieldIsFilled(c);
            } catch {
              return false;
            }
          }).length;
      for (let pass = 0; pass < 3; pass++) {
        if (aborted()) return rep;
        // Give any late-mounting controls a beat to appear before deciding.
        await D.delay(500);
        if (aborted()) return rep;
        const pending = countUnfilledRequired();
        if (!pending) break;
        try {
          if (WD.aa) WD.aa("fillCurrent rescan", { pass: pass + 1, pendingRequired: pending, step });
        } catch {}
        const filledBefore = (rep.filled || []).length;
        await S.fillStep(profile, options || {}, rep);
        if (aborted()) return rep;
        // Nothing new got filled this pass → stop (avoid churning on a control
        // the model genuinely can't answer / the user must complete manually).
        if ((rep.filled || []).length === filledBefore) break;
      }
    }
    // fillStep intentionally skips the Work Experience / Education panel fields
    // (see inExperiencePanel), so fillExperienceExtras is the ONLY thing that fills
    // them, including on onlyInvalid recovery passes (a still-empty School must be
    // retried through the correct search-prompt path, never the generic one).
    // fillExperienceExtras is idempotent and recovery-light (it skips the resume
    // upload / panel-add / degree-LLM work when onlyInvalid is set).
    if (step === "experience") {
      try {
        if (WD.aa) WD.aa("fillExperienceExtras START", { step });
      } catch {}
      await S.fillExperienceExtras(profile, options || {}, rep);
      try {
        if (WD.aa) WD.aa("fillExperienceExtras DONE", { step });
      } catch {}
    }
    try {
      if (WD.aa) {
        WD.aa("fillCurrent DONE", {
          step,
          filled: (rep.filled || []).length,
          missed: (rep.missed || []).length,
          unmatched: (rep.unmatched || []).map((u) => String(u.label || u.key || "").slice(0, 80)),
          filledLabels: (rep.filled || [])
            .map((f) => (typeof f === "string" ? f : (f && f.label) || f))
            .map((s) => String(s || "").slice(0, 60))
            .slice(0, 20),
        });
      }
    } catch {}
    return rep;
  }

  async function clickNext() {
    if (aborted()) return false;
    const cands = [
      S.AID("pageFooterNextButton"),
      S.AID("bottom-navigation-next-button"),
      S.AID("btnNext"),
      S.AID("wizardNextButton"),
    ];
    for (const s of cands) {
      const el = D.q(s);
      if (!el || !D.isVisible(el) || isFinalSubmitControl(el)) continue;
      try {
        if (WD.aa) {
          WD.aa("clickNext", {
            via: s,
            text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40),
          });
        }
      } catch {}
      D.clickEl(el);
      return true;
    }
    const xpathOk = await D.click(
      "//button[contains(.,'Save and Continue') or normalize-space()='Next' or normalize-space()='Continue']"
    );
    try {
      if (WD.aa) WD.aa("clickNext", { via: "xpath", ok: !!xpathOk });
    } catch {}
    return xpathOk;
  }

  // Click the FINAL "Submit" control on the Review step and wait for the
  // thank-you / submitted confirmation. This is the deliberate action that
  // clickNext explicitly refuses to take, the side panel only calls it (via
  // WD_SUBMIT) when the user has turned auto-submit ON. Workday only.
  async function submitApplication() {
    if (aborted()) return { ok: false, aborted: true };
    // Prefer the wizard footer button when it reads as a final Submit.
    let el = null;
    for (const s of [
      S.AID("pageFooterNextButton"),
      S.AID("bottom-navigation-next-button"),
      S.AID("btnNext"),
      S.AID("wizardNextButton"),
    ]) {
      const cand = D.q(s);
      if (cand && D.isVisible(cand) && isFinalSubmitControl(cand)) {
        el = cand;
        break;
      }
    }
    // Fallback: any visible button/link that reads as a final Submit.
    if (!el) {
      el =
        [...document.querySelectorAll('button, [role="button"], a[role="button"], input[type="submit"]')].find(
          (b) => D.isVisible(b) && isFinalSubmitControl(b),
        ) || null;
    }
    if (!el) {
      try {
        if (WD.aa) WD.aa("submitApplication", { ok: false, reason: "no-submit-button" });
      } catch {}
      return { ok: false, reason: "no-submit-button" };
    }
    try {
      if (WD.aa) {
        WD.aa("submitApplication click", {
          text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40),
        });
      }
    } catch {}
    D.clickEl(el);
    // Poll for the submitted confirmation (nav + async post can take a moment).
    for (let i = 0; i < 40; i++) {
      if (aborted()) break;
      try {
        await D.delay(150);
      } catch (e) {
        if (e && e.name === "WDAborted") break;
        throw e;
      }
      if (detectSubmittedPage()) {
        try {
          if (WD.aa) WD.aa("submitApplication", { ok: true, submitted: true });
        } catch {}
        return { ok: true, submitted: true };
      }
    }
    const submitted = detectSubmittedPage();
    try {
      if (WD.aa) WD.aa("submitApplication", { ok: true, submitted });
    } catch {}
    return { ok: true, submitted };
  }

  async function runAll(profile, options, onReport) {
    options = options || {};
    let guard = 0;
    for (;;) {
      if (aborted()) break;
      const step = detectStep();
      if (!step || step === "review" || step === "submitted") break;
      const rep = await fillCurrent(profile, options);
      if (onReport) onReport(rep);
      if (!options.autoAdvance) break;
      if (aborted()) break;
      const ok = await clickNext();
      if (!ok) break;
      await D.delay(1500);
      if (detectStep() === step) break; // validation blocked / stuck - stop safely
      if (++guard > 8) break;
    }
  }

  // ── Before the application: posting → "Start Your Application" → account ──
  // Live DOM (msk.wd108.myworkdayjobs.com): the posting's Apply is
  // a[data-automation-id=adventureButton]; it opens a popup with applyManually /
  // autofillWithResume / useMyLastApplication links; Apply Manually loads a page
  // with signInContent holding either Create Account (email, password,
  // verifyPassword, createAccountCheckbox, createAccountSubmitButton) or Sign In
  // (email, password, signInSubmitButton). Each submit button sits under a
  // click_filter overlay. Every step reloads the page, so the panel calls
  // gateStep once per page and re-injects in between.
  const GATE_VERIFY_RE =
    /(verify|confirm|activate) your (email|e-mail|account)|verification (email|e-mail|link|code)|check your (email|e-mail|inbox)/i;
  const GATE_EXISTS_RE = /already (exists|in use|registered|been used|associated)|account (already )?exists|is already taken/i;

  // Forgot Password confirmation: the reset email is on its way (shown whether or not the account exists).
  const GATE_RESET_SENT_RE = /(receive|sent|send you) an? (e-?mail|message)|check your (e-?mail|inbox)|instructions to reset/i;
  // Workday wants a password reset before this account can be used ("...due to an administrator request.
  // Click Forgot Password to continue.").
  const GATE_NEEDS_RESET_RE = /(need|must|required) to reset your password|click forgot password|password (has )?expired/i;

  function visibleAid(id) {
    return D.qa(S.AID(id)).find(D.isVisible) || null;
  }

  // Errors shown on the account forms only. The page-wide role=alert live
  // region also announces "<Job title> page is loaded", which is not an error.
  function gateErrorText() {
    const scope = visibleAid("signInContent");
    if (!scope) return "";
    const nodes = [
      ...scope.querySelectorAll(
        '[data-automation-id="errorMessage"], [data-automation-id="inputAlert"], [data-automation-id*="rror"], [role="alert"]',
      ),
    ].filter(D.isVisible);
    return nodes
      .map((n) => (n.innerText || "").replace(/\s+/g, " ").trim())
      .filter((t) => t && !/\bpage is loaded\b/i.test(t))
      .join(" ")
      .slice(0, 300);
  }

  function isAccountPage() {
    return !!(visibleAid("signInContent") || visibleAid("verifyPassword") || visibleAid("signInSubmitButton"));
  }

  // Visible password / email boxes on the account card.
  function visiblePasswords() {
    return D.qa('input[type="password"]').filter(D.isVisible);
  }
  function visibleEmailBox() {
    return visibleAid("email") || D.qa('input[type="email"], input[autocomplete="username"]').find(D.isVisible) || null;
  }
  function accountCardText() {
    const scope = visibleAid("signInContent") || document.body;
    return ((scope && scope.innerText) || "").replace(/\s+/g, " ").slice(0, 1500);
  }

  // "Reset Password" page the emailed link opens: new password + confirm, no email box.
  function isResetPasswordPage() {
    if (/\/passwordreset\//i.test(location.pathname) && visiblePasswords().length >= 1) return true;
    return visiblePasswords().length >= 2 && !visibleEmailBox() && /(reset|change|new) password/i.test(accountCardText());
  }

  // "Forgot Password" page: an email box and Reset Password, no password box.
  function isForgotPasswordPage() {
    if (visiblePasswords().length || !visibleEmailBox()) return false;
    return /forgot (your )?password/i.test(accountCardText()) && !!actionButton(/^reset password$/i);
  }

  // A visible button (or Workday's click_filter overlay) by its label.
  function actionButton(re) {
    const nodes = D.qa('button, [role="button"], [data-automation-id="click_filter"], input[type="submit"]').filter(D.isVisible);
    return nodes.find((b) => re.test(String(b.getAttribute("aria-label") || b.innerText || b.value || "").replace(/\s+/g, " ").trim())) || null;
  }

  function gatePage() {
    // Workday's firewall page ("Security Check  Support ID: ...  Client IP: ...") instead of the site.
    if (visibleAid("cloudflare_error")) return "blocked";
    // A removed posting: the career site's "The page you are looking for doesn't exist." (no Apply button).
    if (!visibleAid("adventureButton") && !visibleAid("continueButton") && !D.exists(S.AID("applyFlowPage")) &&
        /the page you are looking for (doesn.t|does not) exist|this job (posting )?is no longer available|job (has been )?(closed|filled)/i.test(((document.body && document.body.innerText) || "").slice(0, 3000))) {
      return "gone";
    }
    if (isResetPasswordPage()) return "resetPassword";
    if (isForgotPasswordPage()) return "forgotPassword";
    if (isAccountPage()) {
      return visibleAid("verifyPassword") || visibleAid("createAccountSubmitButton") ? "createAccount" : "signIn";
    }
    if (visibleAid("applyManually")) return "chooser";
    // Apply, or "Continue Application" when this candidate already started one (a saved draft).
    if ((visibleAid("adventureButton") || visibleAid("continueButton")) && !D.exists(S.AID("applyFlowPage"))) return "posting";
    if (detectStep()) return "form";
    const text = (document.body && document.body.innerText) || "";
    if (GATE_VERIFY_RE.test(text.slice(0, 6000))) return "verifyEmail";
    // Still loading (Apply redirects to /login, which renders slowly behind Workday's loading panel).
    if (visibleAid("wd-LoadingPanel") || visibleAid("loading") || /\/(apply(\/\w+)?|login)\/?$/i.test(location.pathname)) return "loading";
    return null;
  }

  function typeInto(el, value) {
    if (!el) return false;
    try {
      el.focus({ preventScroll: true });
    } catch {}
    D.nativeSet(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    D.nativeSet(el, String(value));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: String(value) }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
    return el.value === String(value);
  }

  function pressSubmit(id) {
    const btn = visibleAid(id);
    if (!btn) return false;
    const wrap = btn.closest('[data-automation-id="noCaptchaWrapper"]') || btn.parentElement;
    const filter = wrap && D.qa(S.AID("click_filter"), wrap).find(D.isVisible);
    D.clickEl(filter || btn);
    return true;
  }

  // One action on the current pre-application page. Returns { page, acted,
  // error }; acted names what was clicked so the panel can tell a stuck page
  // (same page, same action, twice) from progress.
  // The header shows the account menu once the candidate is signed in (the form below can lag behind).
  function signedIn() {
    return !!(visibleAid("utilityButtonAccountTasksMenu") || document.getElementById("accountSettingsButton"));
  }

  // After Create Account / Sign In: wait for Workday to move on (a single-page app: no page load to wait for).
  // An error already on screen before the press (a stale notice) is not this press's result.
  async function awaitGateResult(page, before = "") {
    for (const end = Date.now() + 15000; Date.now() < end; ) {
      await D.delay(500);
      if (signedIn() || gatePage() !== page) return "";
      const e = gateErrorText();
      if (e && e !== before) return e;
    }
    return "";
  }

  async function gateStep(creds, opts = {}) {
    const page = gatePage();
    const error = gateErrorText();
    const out = { page, error, acted: null, signedIn: signedIn() };
    if ((page === "createAccount" || page === "signIn") && out.signedIn) {
      out.acted = "pending"; // signed in already; the application is still loading
      return out;
    }
    // Some tenants (Highmark) open Sign In as a chooser: Google / LinkedIn / "Sign in with email". The email and
    // password boxes appear after "Sign in with email" (the forgot-password link too).
    if ((page === "signIn" || page === "createAccount") && !visiblePasswords().length && visibleAid("SignInWithEmailButton")) {
      D.clickEl(visibleAid("SignInWithEmailButton"));
      out.acted = "toEmailSignIn";
      return out;
    }
    // An unverified account: "Verify your account before you sign in or request a verification email".
    if (opts.requestVerify && (page === "signIn" || page === "createAccount")) {
      const link =
        visibleAid("resendVerificationLink") ||
        actionButton(/request (a |another )?(new )?verification (e-?mail|link)|resend (the )?(account )?(verification|activation)/i) ||
        D.qa("a, button, [role=button], [role=link]").filter(D.isVisible).find((n) => /request a verification email|resend (account )?verification/i.test(n.innerText || ""));
      if (link) {
        D.clickEl(link);
        out.acted = "requestVerify";
        await D.delay(2000);
      }
      try {
        if (WD.aa) WD.aa("gateStep", { page, acted: out.acted || "requestVerify:no-link", error: error.slice(0, 120) });
      } catch {}
      return out;
    }
    // Sign In opened first and the saved password failed: the account may not exist yet. Create Account tells.
    if (page === "signIn" && opts.toCreate) {
      const link = visibleAid("createAccountLink") || actionButton(/^create account$/i);
      if (link) {
        D.clickEl(link);
        out.acted = "toCreate";
      }
      try {
        if (WD.aa) WD.aa("gateStep", { page, acted: out.acted || "toCreate:no-link", error: error.slice(0, 120) });
      } catch {}
      return out;
    }
    if (page === "createAccount" && opts.toSignIn && visibleAid("signInLink")) {
      D.clickEl(visibleAid("signInLink"));
      out.acted = "toSignIn";
      return out;
    }
    // The saved password did not work: Forgot your password? (Create Account links to Sign In first.)
    if (opts.forgot && (page === "signIn" || page === "createAccount")) {
      const link = visibleAid("forgotPasswordLink") || actionButton(/^forgot (your )?password\??$/i);
      if (link) {
        D.clickEl(link);
        out.acted = "toForgot";
      } else if (page === "createAccount" && visibleAid("signInLink")) {
        D.clickEl(visibleAid("signInLink"));
        out.acted = "toSignIn";
      }
      return out;
    }
    if (page === "forgotPassword") {
      if (creds && creds.email) {
        typeInto(visibleEmailBox(), creds.email);
        await D.delay(300);
        const btn = actionButton(/^reset password$/i);
        if (btn) {
          D.clickEl(btn);
          out.acted = "requestReset";
          await D.delay(2500);
          // "You will receive an email with instructions..." is Workday's confirmation, not an error.
          const notice = gateErrorText() || "";
          out.error = GATE_RESET_SENT_RE.test(notice) ? "" : notice;
        }
      }
      return out;
    }
    if (page === "resetPassword") {
      if (creds && creds.password) {
        const boxes = visiblePasswords();
        typeInto(visibleAid("password") || boxes[0], creds.password);
        typeInto(visibleAid("verifyPassword") || boxes[1] || boxes[0], creds.password);
        await D.delay(300);
        const btn = actionButton(/^(reset password|change password|save|submit|continue|update password)$/i);
        if (btn) {
          D.clickEl(btn);
          out.acted = "reset";
          out.error = await awaitGateResult("resetPassword", error);
        }
      }
      return out;
    }
    if (page === "posting") {
      const resume = visibleAid("continueButton");
      D.clickEl(resume || visibleAid("adventureButton"));
      out.acted = "apply";
      if (resume) {
        // The draft opens at its saved step: no Apply Manually chooser follows.
        await D.delay(2500);
        return out;
      }
      await D.waitFor(S.AID("applyManually"), 6000).catch(() => null);
    } else if (page === "chooser") {
      D.clickEl(visibleAid("applyManually"));
      out.acted = "applyManually";
    } else if (page === "createAccount") {
      if (GATE_EXISTS_RE.test(error) && visibleAid("signInLink")) {
        D.clickEl(visibleAid("signInLink"));
        out.acted = "toSignIn";
      } else if (creds && creds.email && creds.password) {
        typeInto(visibleAid("email"), creds.email);
        typeInto(visibleAid("password"), creds.password);
        typeInto(visibleAid("verifyPassword"), creds.password);
        const box = visibleAid("createAccountCheckbox") || D.q(S.AID("createAccountCheckbox"));
        if (box && !box.checked) D.clickEl(box);
        await D.delay(300);
        out.acted = pressSubmit("createAccountSubmitButton") ? "create" : null;
        if (out.acted) out.error = (await awaitGateResult("createAccount")) || out.error;
      }
    } else if (page === "signIn") {
      if (creds && creds.email && creds.password) {
        typeInto(visibleAid("email"), creds.email);
        typeInto(visibleAid("password"), creds.password);
        await D.delay(300);
        out.acted = pressSubmit("signInSubmitButton") ? "signIn" : null;
        if (out.acted) out.error = await awaitGateResult("signIn", error);
      }
    }
    out.signedIn = signedIn();
    try {
      if (WD.aa) WD.aa("gateStep", { page, acted: out.acted, error: error.slice(0, 120) });
    } catch {}
    return out;
  }

  WD.engine = {
    gatePage,
    gateStep,
    detectStep,
    detectSubmittedPage,
    detectValidation,
    fillCurrent,
    clickNext,
    submitApplication,
    runAll,
  };
})();

