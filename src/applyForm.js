// Job links often open the description page, not the form: Workable's
// jobs.workable.com shows the form only after "Apply now", career sites link
// out to their ATS. Before filling, click through to the application and
// confirm a form is on screen.

// Button or link text that opens an application (lowercase, spaces collapsed).
// Arrows, icons and punctuation around the words are allowed ("Apply now →",
// "Apply for this job ↗", "Apply arrow_forward"), as is screen-reader text
// such as "(opens in a new tab)".
const APPLY_WORDS =
  "apply|apply now|apply here|apply online|apply today|easy apply|quick apply|" +
  "apply (to|for) (this |the )?(job|position|role|opening|vacancy)( online| now)?|" +
  "start (your |my )?application|begin (your )?application|i'?m interested|apply on (the )?company (site|website)|" +
  // Guest application next to sign-in / create-account choices (Dayforce: "Apply without an Account").
  "apply without (an |a )?(account|signing in|registering|registration)|apply as (a )?guest|continue as (a )?guest";
const APPLY_TRAIL = "arrow_[a-z_]+|chevron_right|navigate_next|open_in_new|launch|north_east|east|\\(?opens? in (a )?new (tab|window)\\)?";
export const APPLY_TEXT = `^[^a-z0-9']*(${APPLY_WORDS})([^a-z0-9']+(${APPLY_TRAIL}))*[^a-z0-9']*$`;
// Apply buttons that lead to a sign-in or another site's profile instead.
export const NOT_APPLY_TEXT = "linkedin|indeed|google|facebook|seek|sign in|log in|login|register|create account";
// Stable markers on apply buttons whose text may vary or be an icon.
export const APPLY_ATTR = "overview-apply-now|apply-now|apply-button|applybutton|btn-apply|job-apply|apply_button";
// With an email and a name field, how many visible fields make an application
// (email + name + at least one more).
export const MIN_FORM_FIELDS = 3;
// A posting that is gone: expired, filled, closed, removed, or a not-found page.
export const GONE_TEXT =
  "job (was )?not found|(job|position|posting|role|opening|vacancy|requisition|page)s? (you('re| are) looking for |you requested )?" +
  "(is|has been|was|are) (no longer|not) (available|active|open|accepting|found|listed|posted)|" +
  "no longer (available|accepting (applications|candidates)|open|active|exists|posted|listed|being accepted)|" +
  "(job|position|posting|vacancy|opening|requisition|listing) (has )?(expired|been filled|been closed|been removed|been archived|is closed|is expired|is filled)|" +
  "(page|job|position) (could not|couldn'?t|cannot|can'?t) be found|(page|job|position|posting) not found|" +
  "couldn'?t find (anything|the page|that page|the job|this job|that job|the posting|that posting|the position)|" +
  "(job|position|posting|role) is currently not (open|accepting)|currently not open for applications|(page|job|position|posting) (doesn'?t|does not) exist|" +
  "applications? (are |is )?(now )?closed|not accepting (applications|candidates)|^404\\b|\\b404 (error|not found)|error 404|" +
  "you'?ve gone too far|^closed ?: ?[a-z]+ \\d{1,2},? \\d{4}$|(job|position|posting|role)s? (you('re| are) looking for )?may have (closed|expired|been (filled|removed|closed))|(hiring|recruiting|position|job|posting|requisition)( for this (job|position|role))? (has been put|is( currently)?) on hold";
// Where job boards send a dead posting: Greenhouse back to the board with
// ?error=true, Workable to the company page with ?not_found=true.
export const GONE_URL = "[?&](error|not_found)=true\\b|/(404|not-found|job-not-found)(/|$|\\?)";

// Hosts of application systems a careers page may link a posting to.
export const ATS_HOST =
  "(^|\\.)(greenhouse\\.io|lever\\.co|ashbyhq\\.com|smartrecruiters\\.com|workable\\.com|rippling\\.com|myworkdayjobs\\.com|" +
  "icims\\.com|jobvite\\.com|bamboohr\\.com|breezy\\.hr|applytojob\\.com|recruitee\\.com|teamtailor\\.com|pinpointhq\\.com|" +
  "dayforcehcm\\.com|taleo\\.net|ultipro\\.com|jobs\\.gem\\.com|paylocity\\.com|jazzhr\\.com|workforcenow\\.adp\\.com)$";

// What callers say when the page cannot be filled safely.
export const NO_FORM_MESSAGE = "Couldn't find the application form on this page. Open it, then try again.";
export const REDIRECTED_AWAY_MESSAGE =
  "This posting looks closed: the site sent you to its job list instead of the job. Check it on the employer's site.";

// The posting's own id in a job URL: a UUID, a run of 3+ digits, or a mixed letter-digit token (Jobvite o35FAfw7).
const POSTING_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{3,}|(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{6,})$/i;

/**
 * Whether the page the tab ended on dropped the posting a job URL pointed at: a closed posting redirects to the
 * board's job list or the company's site (Rippling, BambooHR, Jobvite). True only when the job URL names a posting id
 * and the page's URL no longer carries it.
 */
export function postingRedirectedAway(jobUrl, pageUrl) {
  let job;
  let page;
  try {
    job = new URL(jobUrl);
    page = new URL(pageUrl);
  } catch {
    return false;
  }
  // Sent up to a parent page of the posting on the same site (Comeet: /jobs/acme/86.005/engineer/EB.470 ->
  // /jobs/acme/86.005, the company's job list), apart from dropping a trailing /apply.
  const segs = (u) => u.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p).toLowerCase());
  const js = segs(job);
  const ps = segs(page);
  if (
    job.hostname === page.hostname &&
    ps.length >= 1 &&
    ps.length < js.length &&
    ps.every((p, i) => p === js[i]) &&
    !js.slice(ps.length).every((p) => /^(apply|application|applications)$/.test(p))
  ) {
    return true;
  }
  const ids = job.pathname.split("/").map((p) => decodeURIComponent(p)).filter((p) => POSTING_ID_RE.test(p));
  if (!ids.length) return false;
  const here = decodeURIComponent(page.pathname + page.search).toLowerCase();
  return !ids.some((id) => here.includes(id.toLowerCase()));
}
export const NEEDS_ACCOUNT_MESSAGE = "This site wants you to sign in or create an account before applying. Do that, open the application, then try again.";

export function isGoneText(text) {
  const t = String(text || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
  return !!t && new RegExp(GONE_TEXT).test(t);
}

export function isApplyText(text) {
  const t = String(text || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
  return !!t && new RegExp(APPLY_TEXT).test(t) && !new RegExp(NOT_APPLY_TEXT).test(t);
}

/**
 * Runs in the page (chrome.scripting, so it must stay self-contained): reports
 * whether an application form is showing and, when `act` is set and none is,
 * opens the application. Links are returned for the caller to load in the same
 * tab, so target=_blank does not scatter tabs.
 *
 * Visible inputs alone are not an application: career pages carry job filters,
 * "refer a friend" and "email me this job" forms, job-alert signups and
 * sign-in walls. A form counts only on application evidence: a resume/CV
 * upload, or an email plus a name plus another field. A password box without
 * an upload is an account wall and is reported as `account`.
 * Open shadow roots (SmartRecruiters' web components) are searched too.
 */
export function probeApplyPage(rules, act) {
  const visible = (el) => {
    try {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch {
      return false;
    }
  };
  const text = (el) =>
    String(el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "")
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  // querySelectorAll does not enter shadow roots; walk the open ones.
  const deepAll = (sel) => {
    const out = [];
    const walk = (root, depth) => {
      out.push(...Array.from(root.querySelectorAll(sel)));
      if (depth > 8) return;
      for (const node of Array.from(root.querySelectorAll("*"))) if (node.shadowRoot) walk(node.shadowRoot, depth + 1);
    };
    walk(document, 0);
    return out;
  };
  const attr = (el, k) => (el && el.getAttribute && el.getAttribute(k)) || "";
  const labelOf = (el) => {
    let t = "";
    try {
      if (el.labels) t = Array.from(el.labels, (l) => l.innerText || l.textContent || "").join(" ");
    } catch {
      /* ignore */
    }
    const by = attr(el, "aria-labelledby");
    if (by) {
      const root = el.getRootNode ? el.getRootNode() : document;
      for (const id of by.split(/\s+/)) {
        const n = root && root.getElementById ? root.getElementById(id) : null;
        if (n) t += " " + (n.innerText || n.textContent || "");
      }
    }
    return t;
  };
  // The visible label of a control that has no other identity: the control-free block just above its
  // wrapper. Gem (jobs.gem.com) renders <span>First name *</span> next to a bare <input type=text> with
  // no name, id, placeholder, <label> or aria, and no <form>. Same rule as the engine's questionAbove.
  const textAbove = (el) => {
    try {
      let node = el;
      for (let depth = 0; node && depth < 6; depth++) {
        const prev = node.previousElementSibling;
        if (prev) {
          if (prev.querySelector("input, select, textarea, button, [role=combobox], [role=radio]")) return "";
          const t = String(prev.innerText || prev.textContent || "").replace(/\s+/g, " ").trim();
          return t.length <= 120 ? t : "";
        }
        node = node.parentElement;
        if (!node || node.tagName === "FORM" || node.tagName === "BODY") return "";
      }
    } catch {
      /* ignore */
    }
    return "";
  };
  const describe = (el) => {
    const own = [el.name, el.id, el.placeholder, attr(el, "autocomplete"), attr(el, "aria-label"), attr(el, "data-ui"), attr(el, "data-qa"), attr(el, "data-testid"), labelOf(el)]
      .filter(Boolean)
      .join(" ");
    return (own.trim() ? own : textAbove(el)).toLowerCase();
  };
  const fieldSel = "input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=search]):not([type=image]):not([type=reset]), textarea, select";
  const emailRe = /e-?mail/;
  const nameRe = /(^|[^a-z])(first|last|full|given|family|legal|preferred|candidate|sur|f|l)?[-_ .]?name([^a-z]|$)/;
  const friendRe = /friend|recipient|colleague/;
  // Career pages put job-alert and newsletter signups (name, email, interests)
  // next to the description; those are not the application.
  const signupRe = /job.?alert|newsletter|subscri|talent.?(community|network|pool)|join our talent|stay (connected|in touch)|get (notified|job updates)|keep me (posted|updated)/i;
  // Forms that pass the posting on rather than apply to it.
  const referRe = /refer[-_ ]?(a[-_ ])?(friend|someone|candidate)|referral[-_ ]?form|share[-_ ](this[-_ ])?(job|position|role|posting)|e-?mail[-_ ](me[-_ ])?this[-_ ](job|position|role|posting)|send[-_ ](this[-_ ])?(job|position)?[-_ ]?to[-_ ](a[-_ ])?friend|tell[-_ ]a[-_ ]friend/i;

  // Nearest <form>, climbing out of shadow roots; null for formless pages.
  const formOf = (el) => {
    let node = el;
    for (let i = 0; node && i < 12; i++) {
      const f = node.closest ? node.closest("form") : null;
      if (f) return f;
      const root = node.getRootNode ? node.getRootNode() : null;
      node = root && root.host ? root.host : null;
    }
    return null;
  };
  const PAGE = { page: true };
  const groups = new Map();
  let fields = 0;
  for (const el of deepAll(fieldSel)) {
    const isFile = String(el.type || "").toLowerCase() === "file";
    const shown = visible(el);
    // Upload inputs are usually hidden behind a styled button; the rest must show.
    if (!shown && !isFile) continue;
    if (el.closest && el.closest("header, nav, footer, [role=search], [role=dialog][data-ui=cookie-consent]")) continue;
    if (/search|newsletter|subscribe/i.test(`${el.name} ${el.id} ${el.placeholder || ""}`)) continue;
    const key = formOf(el) || PAGE;
    if (!groups.has(key)) groups.set(key, { shown: 0, file: false, email: false, name: false, password: false, user: false, phone: false, friend: false });
    const g = groups.get(key);
    if (shown) {
      fields += 1;
      g.shown += 1;
    }
    const d = describe(el);
    if (isFile) {
      // A photo upload is not a resume.
      if (!/^\s*(image\/[^,]*|\.(png|jpe?g|gif|webp))(\s*,\s*(image\/[^,]*|\.(png|jpe?g|gif|webp)))*\s*$/i.test(attr(el, "accept"))) g.file = true;
      continue;
    }
    if (String(el.type || "").toLowerCase() === "password") g.password = true;
    else if (String(el.type || "").toLowerCase() === "email" || emailRe.test(d)) g.email = true;
    else if (/user.?(name|id)|login/.test(d)) g.user = true;
    else if (nameRe.test(d) && !/company.?name|file.?name/.test(d)) g.name = true;
    if (String(el.type || "").toLowerCase() === "tel" || /phone|mobile/.test(d)) g.phone = true;
    if (friendRe.test(d)) g.friend = true;
  }

  const formMarks = new Map();
  const marksOf = (form) => {
    if (!formMarks.has(form)) {
      const own = [form.id, form.className && String(form.className), attr(form, "action"), attr(form, "name"), attr(form, "aria-label"), attr(form, "data-ui"), attr(form, "data-testid")].join(" ");
      let inner = "";
      try {
        inner = Array.from(form.querySelectorAll("[class], [id]"), (n) => `${n.id} ${String(n.className)}`).join(" ");
      } catch {
        /* ignore */
      }
      formMarks.set(form, { own, inner, text: String(form.innerText || "").slice(0, 300) });
    }
    return formMarks.get(form);
  };
  // A sign-in step that asks for the email first (the password comes next).
  const accountRe = /sign[-_ ]?in|log[-_ ]?in|create (an |your )?account|sign[-_ ]?up|register/i;
  let ready = false;
  let account = false;
  for (const [key, g] of groups) {
    // A password box without an upload is a sign-in or sign-up, even when the
    // page wraps it in one big form with a job-alert block (SuccessFactors).
    if (g.password && !g.file) {
      account = true;
      continue;
    }
    const m = key === PAGE ? { own: "", inner: "", text: "" } : marksOf(key);
    if (key !== PAGE) {
      // An upload or a phone number marks an application even if the form
      // offers to join a talent pool or subscribe to texts.
      if (!g.file && (signupRe.test(m.own) || (!g.phone && (signupRe.test(m.inner) || signupRe.test(m.text))))) continue;
      if (referRe.test(m.own) || (!g.file && (referRe.test(m.inner) || referRe.test(m.text)))) continue;
    }
    if (g.friend && !g.file) continue;
    if (!g.file && (g.email || g.user) && !g.name && accountRe.test(`${document.title || ""} ${m.own} ${m.text}`)) {
      account = true;
      continue;
    }
    // A formless page needs more than a stray upload control.
    const upload = g.file && g.shown >= 1 && (key !== PAGE || g.email || g.name);
    const contact = g.email && g.name && g.shown >= rules.minFields;
    if (upload || contact) ready = true;
  }
  if (ready) account = false;
  // A sign-in wall offering only "Sign in with Microsoft / Google / LinkedIn" buttons has no password box.
  if (!ready && !account) {
    try {
      const oauthRe = /^(sign[- ]?in|log[- ]?in|continue|sign[- ]?up|apply) (with|using|via) (microsoft|google|linkedin|facebook|apple|indeed)/;
      const providers = deepAll("a, button, [role=button]").filter(
        (el) => visible(el) && (oauthRe.test(text(el)) || /provider-signin|social-login|oauth/i.test(String(el.className || "")))
      );
      if (providers.length >= 2) account = true;
    } catch {
      /* ignore */
    }
  }
  // iCIMS opens every application with "Enter Your Information" (email, then Next). It is a step of the
  // application, not an account wall: the iCIMS engine passes it.
  let gate = null;
  try {
    if (!ready && document.getElementById("enterEmailForm")) gate = "icims-email";
  } catch {
    /* no getElementById (tests) */
  }
  if (gate) account = false;
  // An ATS page that only redirects: "Please visit this job on indeed.com to apply." Names the site to use.
  let elsewhere = null;
  if (!ready && !gate) {
    try {
      const m = /\b(?:please )?(?:visit|view|find) this (?:job|position|posting|role) on ([a-z0-9-]+(?:\.[a-z0-9-]+)+) to apply\b/i.exec(
        String((document.body && document.body.innerText) || "").replace(/\s+/g, " ").slice(0, 4000),
      );
      if (m) elsewhere = m[1].toLowerCase();
    } catch {
      /* ignore */
    }
  }
  // Jobvite asks for a data-privacy acknowledgement (residence/language policy, then Accept) before its form.
  let consent = null;
  try {
    const sel = !ready && document.getElementById("jv-country-select");
    if (sel && visible(sel)) consent = "jobvite";
  } catch {
    /* tests */
  }
  if (consent) account = false;

  // Only a page without a form can be a dead posting. Headings and alerts are
  // read in full; body text only on a sparse page, where a description
  // mentioning "applications closed on Friday" cannot be the cause.
  // A hidden or pixel-sized iframe (ad and analytics tags: Google's conversion frame renders "404. That's an
  // error.") is never the posting, so it can't report the posting gone or a block page. Applies to anyone who granted
  // all sites (auto-apply), whose probe runs in every frame.
  let tinyFrame = false;
  try {
    tinyFrame = window.top !== window && (window.innerWidth < 200 || window.innerHeight < 100);
  } catch {
    tinyFrame = false;
  }
  let gone = false;
  if (!ready && !account && !tinyFrame && rules.goneText) {
    const goneRe = new RegExp(rules.goneText);
    const norm = (t) => String(t || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
    gone = !!rules.goneUrl && new RegExp(rules.goneUrl, "i").test(String(location.pathname || "") + String(location.search || ""));
    if (!gone) {
      const noticeSel = "h1, h2, h3, [role=alert], [class*=flash], [class*=alert], [class*=error], [class*=notice], [class*=not-found], [class*=notfound], [class*=empty-state], .opportunity-sidebar li";
      const notices = [document.title, ...Array.from(document.querySelectorAll(noticeSel)).filter(visible).map(text)];
      gone = notices.some((t) => goneRe.test(norm(t)));
    }
    if (!gone) {
      const body = norm(document.body && document.body.innerText);
      // A status banner sits above the description, so the top of a long page counts too.
      gone = body.length > 0 && (body.length < 1500 ? goneRe.test(body) : goneRe.test(body.slice(0, 600)));
    }
    if (!gone) {
      // A short standalone status line anywhere (TriNet puts "This job is currently not open for applications." in a
      // sidebar after the description). Only unmistakable wording, so description lines never count.
      const strict = /^(this )?(job|position|posting|role) is (currently )?not open for applications\.?$|^(we are |we're )?no longer accepting applications( for this (job|position|role))?\.?$|^applications are (now )?closed\.?$/;
      const leaves = Array.from(document.querySelectorAll("p, div, span, li")).filter((e) => !e.childElementCount && visible(e));
      gone = leaves.some((e) => {
        const t = norm(text(e));
        return t.length < 120 && strict.test(t);
      });
    }
  }
  const base = account ? { ready, fields, gone, account } : { ready, fields, gone };
  if (gate) base.gate = gate;
  if (elsewhere) base.elsewhere = elsewhere;
  if (consent) base.consent = consent;
  // A "confirm you are human" wall (AWS WAF, Cloudflare): never clicked through; the person does it.
  try {
    const wallEl = document.querySelector("#captcha-container, .amzn-captcha-root, #challenge-form, #cf-challenge-running, #challenge-stage");
    const head = `${document.title || ""} ${text(document.querySelector("h1") || document.body || document.documentElement).slice(0, 200)}`;
    if (
      !ready &&
      !tinyFrame &&
      (wallEl ||
        /confirm you('| a)re (a )?human|verify you are human|just a moment\.\.\.|detected suspicious behaviou?r|unusual (behaviou?r|activity|traffic)/i.test(head))
    ) {
      base.botWall = true;
    }
    const bodyText = String((document.body && document.body.innerText) || "").replace(/\s+/g, " ").trim();
    if (!ready && !tinyFrame && bodyText.length < 300 && /^(403 forbidden|forbidden|access denied|429 too many requests|request blocked)\b/i.test(bodyText)) {
      base.httpBlocked = true;
    }
  } catch {
    /* ignore */
  }
  if (ready || gone || gate || consent || base.botWall || base.httpBlocked || !act) return base;

  // Lazy Turbo frames (Teamtailor's application form) wait for an IntersectionObserver that never fires in a
  // background tab: load them now.
  try {
    for (const f of Array.from(document.querySelectorAll('turbo-frame[loading="lazy"][src]:not([complete])'))) f.setAttribute("loading", "eager");
  } catch {
    /* ignore */
  }
  // An embedded Greenhouse board: open its frame full-page, where the form loads without the host page's scripts
  // (lazy-loading plugins such as NitroPack hold the embed back in a background tab). Without the frame yet, the
  // board comes from the embed script and the job from ?gh_jid=.
  try {
    if (typeof window !== "undefined" && window.top === window) {
      const gh = document.querySelector("iframe#grnhse_iframe");
      const src = gh && (gh.getAttribute("src") || gh.getAttribute("nitro-lazy-src") || gh.getAttribute("data-src"));
      if (src && /^https:/i.test(src)) return { ready: false, fields, label: "Application form", href: new URL(src, location.href).href };
      if (document.getElementById("grnhse_app")) {
        const jid = new URLSearchParams(location.search).get("gh_jid");
        let board = "";
        for (const sc of Array.from(document.querySelectorAll("script"))) {
          const u = sc.getAttribute("src") || sc.getAttribute("data-src") || sc.getAttribute("nitro-src") || sc.getAttribute("nitro-lazy-src") || "";
          const m = u.match(/greenhouse\.io\/embed\/job_board\/js\?for=([\w-]+)/i);
          if (m) board = m[1];
        }
        if (board && jid) {
          return { ready: false, fields, label: "Application form", href: `https://job-boards.greenhouse.io/embed/job_app?for=${board}&token=${encodeURIComponent(jid)}` };
        }
        base.embedPending = true;
      }
    }
  } catch {
    /* ignore */
  }

  const applyText = new RegExp(rules.applyText);
  const notApply = new RegExp(rules.notApplyText);
  const applyAttr = new RegExp(rules.applyAttr);
  const candidates = deepAll("a, button, [role=button], input[type=button], input[type=submit]")
    .filter((el) => visible(el) && !el.disabled && attr(el, "aria-disabled") !== "true" && !(el.closest && el.closest("[id*=captcha], [class*=captcha]")))
    .map((el) => {
      // A button inside a web component's shadow root shows the host's slotted text (UKG <ukg-button>).
      const root = el.getRootNode ? el.getRootNode() : null;
      const host = root && root.host ? root.host : null;
      const t = text(el) || (host ? text(host) : "");
      const attrs = [el.id, el.className && String(el.className), attr(el, "data-ui"), attr(el, "data-testid"), attr(el, "data-qa"), host && String(host.className || "")]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!t || notApply.test(t) || t.length > 60) return null;
      const score = applyText.test(t) ? 2 : applyAttr.test(attrs) && /apply/.test(t) ? 1 : 0;
      return score ? { el, t, score } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  const hit = candidates[0];
  if (!hit) {
    // A careers page listing jobs: the link to this posting on a known ATS (its text carries the job title).
    const n = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const STOP = new Set(
      "a an and or the of for to in at with remote hybrid onsite on site us usa united states canada full time part contract apply".split(" ")
    );
    const words = (v) => n(v).split(" ").filter((w) => w.length > 1 && !STOP.has(w));
    const wantW = words(rules.jobTitle);
    if (wantW.length < 2 || /^untitled role$/i.test(String(rules.jobTitle || "")) || !rules.atsHost) return base;
    const ats = new RegExp(rules.atsHost, "i");
    let best = null;
    let bestScore = 0;
    let atsLinks = 0;
    for (const a of deepAll("a[href], a[data-href]").filter(visible)) {
      let u;
      try {
        u = new URL(attr(a, "href") || attr(a, "data-href"), location.href);
      } catch {
        continue;
      }
      if (!/^https?:$/.test(u.protocol) || !ats.test(u.hostname) || u.hostname === location.hostname) continue;
      atsLinks++;
      const full = String(a.innerText || a.textContent || "");
      const all = new Set(words(full));
      const head = words(full.split("\n").find((l) => l.trim()) || "");
      const linkInTitle = head.length >= 2 && head.every((w) => wantW.includes(w));
      const titleInLink = wantW.every((w) => all.has(w));
      const score = linkInTitle || titleInLink ? 1 : wantW.filter((w) => all.has(w)).length / wantW.length;
      if (score > bestScore) {
        bestScore = score;
        best = u;
      }
    }
    if (!best || (bestScore < 1 && !(atsLinks === 1 && bestScore >= 0.6))) return base;
    const label = String(rules.jobTitle).slice(0, 60);
    if (act === "peek") return { ...base, candidate: { label, score: 0.5 } };
    return { ready: false, fields, label, href: best.href };
  }
  if (act === "peek") return { ...base, candidate: { label: hit.t, score: hit.score } };
  // In a sub-frame (iCIMS renders the job in #icims_content_iframe) the link is clicked in place.
  const framed = typeof window !== "undefined" && window.top !== window;
  const href = hit.el.tagName === "A" && !framed ? attr(hit.el, "href") : "";
  if (href && !/^(#|javascript:|mailto:)/i.test(href)) {
    try {
      const url = new URL(href, location.href);
      if (url.href.split("#")[0] !== location.href.split("#")[0]) return { ready: false, fields, label: hit.t, href: url.href };
    } catch {
      /* fall through to a click */
    }
  }
  try {
    hit.el.scrollIntoView({ block: "center" });
  } catch {
    /* ignore */
  }
  // Tab-style triggers (Radix on Recruitee) switch on mousedown, not click: press like a pointer first.
  try {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      const Ev = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      hit.el.dispatchEvent(new Ev(type, { bubbles: true, cancelable: true, button: 0, view: window }));
    }
    if (attr(hit.el, "role") === "tab" && hit.el.focus) hit.el.focus();
  } catch {
    /* no event constructors (tests) */
  }
  hit.el.click();
  return { ready: false, fields, label: hit.t, clicked: true };
}

const RULES = { applyText: APPLY_TEXT, notApplyText: NOT_APPLY_TEXT, applyAttr: APPLY_ATTR, minFields: MIN_FORM_FIELDS, goneText: GONE_TEXT, goneUrl: GONE_URL, atsHost: ATS_HOST };
// The rules probeApplyPage is called with (tests and tooling run it directly).
export const PROBE_RULES = RULES;
const HOPS = 3;

/**
 * Jobvite's Data Consent step (runs in the page): choose the residence/language policy - the United States one when
 * listed, else Global, else the only one - then Accept. Returns { clicked, label } or { error }.
 */
export async function passJobviteConsent(residence = "") {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const sel = document.getElementById("jv-country-select");
  if (!sel) return { error: "no consent select" };
  const L = (o) => String(o.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
  const opts = Array.from(sel.options).filter((o) => o.value && !/^\?/.test(o.value) && !/^select\b/.test(L(o)));
  if (!opts.length) return { error: "no consent policies" };
  // Residence words ("california, ca, united states"), matched as whole words so "Non-California" never matches.
  const r = ` ${String(residence || "").toLowerCase().replace(/[^a-z]+/g, " ").trim()} `;
  const us = /\b(united states|usa?)\b/.test(r); // unknown residence never picks a state-specific policy
  const pick =
    (r.trim() && opts.find((o) => L(o).length > 2 && !/^non[- ]/.test(L(o)) && r.includes(` ${L(o).replace(/[^a-z]+/g, " ").trim()} `))) ||
    opts.find((o) => /united states|\busa?\b|english \(us\)/.test(L(o))) ||
    (us && opts.find((o) => /^non[- ]?california\b/.test(L(o))) && !/\bcalifornia\b/.test(r) ? opts.find((o) => /^non[- ]?california\b/.test(L(o))) : null) ||
    opts.find((o) => /global|^other\b|all other|rest of (the )?world|international/.test(L(o))) ||
    (opts.length === 1 ? opts[0] : null);
  if (!pick) return { error: `no consent policy fits (${opts.map(L).join(", ")})` };
  if (sel.value !== pick.value) {
    pick.selected = true;
    sel.value = pick.value;
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const form = sel.closest("form") || document;
  for (let i = 0; i < 20; i++) {
    await wait(500);
    const accept = Array.from(form.querySelectorAll("button, a, input[type=button], input[type=submit]")).find((b) => {
      const t = String(b.innerText || b.value || "").trim().toLowerCase();
      const r = b.getBoundingClientRect();
      return /^(i )?(accept|agree)\b/.test(t) && r.width > 0 && r.height > 0 && !b.disabled;
    });
    if (accept) {
      // Accept re-routes the frame: click after this result has been returned, or the result is lost.
      setTimeout(() => accept.click(), 50);
      return { clicked: true, label: "Accept data consent" };
    }
  }
  return { error: "the Accept button did not appear" };
}

const US_STATE_NAMES = {
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut", de: "delaware",
  dc: "district of columbia", fl: "florida", ga: "georgia", hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa",
  ks: "kansas", ky: "kentucky", la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts", mi: "michigan", mn: "minnesota",
  ms: "mississippi", mo: "missouri", mt: "montana", ne: "nebraska", nv: "nevada", nh: "new hampshire", nj: "new jersey",
  nm: "new mexico", ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio", ok: "oklahoma", or: "oregon",
  pa: "pennsylvania", ri: "rhode island", sc: "south carolina", sd: "south dakota", tn: "tennessee", tx: "texas", ut: "utah",
  vt: "vermont", va: "virginia", wa: "washington", wv: "west virginia", wi: "wisconsin", wy: "wyoming",
};

/** "california, ca, united states" from a profile address (or a function resolving to one). */
async function residenceText(source) {
  let addr = source;
  try {
    if (typeof source === "function") addr = await source();
  } catch {
    addr = null;
  }
  if (!addr) return "";
  if (typeof addr === "string") return addr;
  const st = String(addr.state || "").trim();
  const full = US_STATE_NAMES[st.toLowerCase()] || "";
  return [full, st, addr.country || (full ? "united states" : "")].filter(Boolean).join(", ");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function probe(tabId, act, rules = RULES) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: !act },
      func: probeApplyPage,
      args: [rules, act],
    });
    return (results || []).map((r) => r && r.result).filter(Boolean);
  } catch {
    return [];
  }
}

/** Act on the frame whose Apply control scores best (the top frame wins ties): job sites such as iCIMS
 *  render the posting, and its Apply link, inside an iframe. */
async function act(tabId, rules = RULES) {
  let peeks = [];
  try {
    peeks = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: probeApplyPage, args: [rules, "peek"] });
  } catch {
    return null;
  }
  const seen = (peeks || []).filter((r) => r && r.result);
  const done = seen.find((r) => r.result.ready || r.result.gone || r.result.gate);
  if (done) return done.result;
  const account = seen.some((r) => r.result.account);
  const wall = seen.find((r) => r.result.botWall || r.result.httpBlocked);
  if (wall) return wall.result;
  const embed = seen.find((r) => r.frameId === 0 && r.result.href);
  if (embed) return embed.result;
  const embedPending = seen.some((r) => r.result.embedPending);
  let best = null;
  for (const r of seen) {
    const c = r.result.candidate;
    if (!c) continue;
    if (!best || c.score > best.c.score || (c.score === best.c.score && r.frameId === 0)) best = { frameId: r.frameId, c };
  }
  if (!best) return { ready: false, fields: 0, gone: false, ...(account ? { account } : {}), ...(embedPending ? { embedPending } : {}) };
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [best.frameId] }, func: probeApplyPage, args: [rules, true] });
    const out = res && res.result;
    return out ? { ...out, ...(account ? { account } : {}) } : null;
  } catch {
    return null;
  }
}

async function settled(tabId, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (tab.status === "complete") return true;
    await sleep(400);
  }
  return true;
}

// Pages that mount the form on an animation frame (Workable) do nothing in a
// hidden tab, so after this long the tab is shown once.
const FOCUS_AFTER_MS = 3000;
const RENDER_WAIT_MS = 8000;

/**
 * Make sure the tab shows an application form, clicking through "Apply" up to
 * a few times. A click that opens a new tab is folded back into this one.
 * `focus(tabId)` brings a background tab to the front when the form is slow.
 * Returns { ready, gone, account, gate, steps: [labels clicked], tab }; `gate` names a known pre-form step
 * the platform engine passes itself (iCIMS "Enter Your Information"); `gone` means
 * the posting itself is expired or removed, `account` that the page asks to
 * sign in or create an account instead of showing an application.
 */
export async function reachApplicationForm(tabId, opts = {}) {
  const { onStep = () => {}, waitMs = 15_000, focus = null } = opts;
  // The job title lets a careers page's link to this posting on an ATS count as the way in.
  const rules = opts.jobTitle ? { ...RULES, jobTitle: String(opts.jobTitle) } : RULES;
  const steps = [];
  let account = false;
  let consents = 0;
  for (let hop = 0; hop <= HOPS; hop++) {
    const frames = await probe(tabId, false);
    account = frames.some((f) => f.account);
    if (frames.some((f) => f.ready)) return { ready: true, gone: false, steps, tab: await chrome.tabs.get(tabId) };
    if (frames.some((f) => f.gone)) return { ready: false, gone: true, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
    if (frames.some((f) => f.botWall)) return { ready: false, gone: false, botWall: true, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
    if (frames.some((f) => f.httpBlocked)) return { ready: false, gone: false, httpBlocked: true, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
    const gated = frames.find((f) => f.gate);
    if (gated) return { ready: false, gone: false, gate: gated.gate, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
    if (frames.some((f) => f.consent === "jobvite") && consents < 2) {
      consents++;
      hop--; // the consent step is part of the application, not an Apply hop
      onStep("Accepting the data consent…");
      let res = null;
      try {
        const residence = await residenceText(opts.residence);
        const out = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: passJobviteConsent, args: [residence] });
        const rs = (out || []).map((r) => r && r.result).filter(Boolean);
        // Frames without the consent select answer "no consent select": the consent frame's answer wins.
        res = rs.find((r) => r.clicked) || rs.find((r) => r.error && r.error !== "no consent select") || null;
      } catch {
        res = null;
      }
      if (!res) {
        // The answer was lost: if the consent step is gone, Accept went through.
        await sleep(1500);
        await settled(tabId, 30_000);
        const again = await probe(tabId, false);
        if (!again.some((f) => f.consent === "jobvite")) {
          steps.push("Accept data consent");
          continue;
        }
      }
      if (!res || !res.clicked) {
        const why = (res && res.error) || "the consent step could not be completed";
        return { ready: false, gone: false, consentError: `Jobvite's Data Consent step: ${why}. Choose your residence and click Accept on the page.`, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
      }
      steps.push(res.label);
      await sleep(1500);
      await settled(tabId, 30_000);
      continue;
    }
    if (hop === HOPS) break;

    const opened = [];
    const onCreated = (t) => {
      if (t.openerTabId === tabId) opened.push(t.id);
    };
    chrome.tabs.onCreated.addListener(onCreated);
    let action;
    try {
      // Single-page job sites draw the Apply button a while after the tab
      // reports loaded, so the first page gets time to render.
      const renderStart = Date.now();
      let renderEnd = renderStart + (hop === 0 ? RENDER_WAIT_MS : 0);
      let shown = false;
      for (;;) {
        action = await act(tabId, rules);
        if (action && (action.ready || action.gone || action.href || action.clicked || action.botWall || action.httpBlocked)) break;
        // An embedded board (Greenhouse) whose frame has not loaded yet: give it longer.
        if (action && action.embedPending) renderEnd = Math.max(renderEnd, renderStart + 20_000);
        if (Date.now() >= renderEnd) break;
        if (focus && !shown && Date.now() - renderStart >= FOCUS_AFTER_MS) {
          shown = true;
          await Promise.resolve(focus(tabId)).catch(() => {});
        }
        await sleep(800);
      }
    } finally {
      setTimeout(() => chrome.tabs.onCreated.removeListener(onCreated), 3000);
    }
    if (action && action.ready) return { ready: true, gone: false, steps, tab: await chrome.tabs.get(tabId) };
    if (action && action.botWall) return { ready: false, gone: false, botWall: true, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
    if (action && action.httpBlocked) return { ready: false, gone: false, httpBlocked: true, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
    if (action && action.gate) return { ready: false, gone: false, gate: action.gate, steps, tab: await chrome.tabs.get(tabId) };
    if (action && action.gone) return { ready: false, gone: true, steps, tab: await chrome.tabs.get(tabId).catch(() => null) };
    if (action && action.account) account = true;
    if (!action || !(action.href || action.clicked)) break;
    steps.push(action.label || "Apply");
    onStep(`Opening the application ("${action.label || "Apply"}")…`);
    if (action.href) {
      await chrome.tabs.update(tabId, { url: action.href });
      await sleep(500);
      await settled(tabId, 45_000);
    }

    // A form mounted in place, a page load, or a new tab: wait for whichever comes.
    const clickedAt = Date.now();
    const end = clickedAt + waitMs;
    let focused = false;
    while (Date.now() < end) {
      await sleep(700);
      if (focus && !focused && Date.now() - clickedAt >= FOCUS_AFTER_MS) {
        focused = true;
        await Promise.resolve(focus(tabId)).catch(() => {});
      }
      if (opened.length) {
        const extra = await chrome.tabs.get(opened[0]).catch(() => null);
        const url = extra && (extra.pendingUrl || extra.url);
        if (url && /^https?:/i.test(url)) {
          await chrome.tabs.remove(opened[0]).catch(() => {});
          opened.length = 0;
          await chrome.tabs.update(tabId, { url });
          await sleep(500);
          await settled(tabId, 45_000);
        }
      }
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return { ready: false, gone: false, steps, tab: null };
      if (tab.status !== "complete") continue;
      const now = await probe(tabId, false);
      if (now.some((f) => f.ready || f.gone || f.account || f.gate || f.consent || f.botWall || f.httpBlocked)) break;
    }
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  // The same Apply clicked again and again opened nothing: a stray sign-in box elsewhere on the
  // page (an employee "Log in") is not the reason, so report the failed click instead.
  const stuck = steps.length >= 2 && steps[steps.length - 1] === steps[steps.length - 2];
  try {
    const u = new URL((tab && tab.url) || "");
    if (/^signin[-.]/i.test(u.hostname) || /\/(authorize|u\/login)(\/|$)/i.test(u.pathname)) account = true;
  } catch {
    /* no URL */
  }
  if (account && !stuck) return { ready: false, gone: false, account: true, steps, tab };
  return { ready: false, gone: !!tab && (await jobGone(tabId, GONE_WAIT_MS)), steps, tab };
}

/**
 * After the Apply hop lands on a page that shows neither a form nor a known gate yet, keep looking for a while: an
 * ATS framed in a careers page (iCIMS's in_iframe=1 document) loads after the outer page, whose own "Log in" link
 * otherwise reads as an account wall. Returns { ready } | { gate } | { gone } | { elsewhere } | {} on timeout.
 */
export async function awaitFormOrGate(tabId, waitMs = 12_000) {
  const end = Date.now() + waitMs;
  for (;;) {
    const frames = await probe(tabId, false);
    if (frames.some((f) => f.ready)) return { ready: true };
    const gated = frames.find((f) => f.gate);
    if (gated) return { gate: gated.gate };
    if (frames.some((f) => f.gone)) return { gone: true };
    const away = frames.find((f) => f.elsewhere);
    if (away) return { elsewhere: away.elsewhere };
    if (Date.now() >= end) return {};
    await sleep(800);
  }
}

// Single-page job sites render their "not found" notice a moment after load.
const GONE_WAIT_MS = 4000;

/** Whether the tab shows an expired or removed posting (and no form), polling briefly. */
export async function jobGone(tabId, waitMs = GONE_WAIT_MS) {
  const end = Date.now() + waitMs;
  for (;;) {
    const frames = await probe(tabId, false);
    if (frames.some((f) => f.ready)) return false;
    if (frames.some((f) => f.gone)) return true;
    if (Date.now() >= end) return false;
    await sleep(800);
  }
}
