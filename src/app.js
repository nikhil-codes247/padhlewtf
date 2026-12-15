/**
 * app.js — boot, shell, router, event delegation, modal / toast / confirm
 * infrastructure, chart tooltips and keyboard shortcuts.
 *
 * Data flow: user event -> ACTIONS (mutates store) -> store emits -> renderRoute
 * re-renders the current view. Views are pure functions of the store; nothing in
 * a view reaches into the DOM to change data.
 *
 * This file is the orchestrator: it imports view modules and UI infrastructure
 * modules, wires them together in main(), and exports renderRoute for use by
 * split-out modules (clocks, events, shells).
 */
import { store } from "./core/store.js?v=pyqrun2";
import { todayISO } from "./core/dates.js?v=pyqrun2";
import { esc, h } from "./ui/dom.js?v=pyqrun2";
import { ACTIONS } from "./ui/actions.js?v=pyqrun2";
Object.assign(ACTIONS, FlashcardActions.ACTIONS, QuestionActions.ACTIONS, BoardExamActions);
import { brand, TAGLINE } from "./core/branding.js?v=pyqrun2";
import { nativeTheme } from "./core/native.js?v=pyqrun2";
import {
  account, initAccount, isSignedIn, subscribeAccount, hasPaidAccess, signOutAccount,
} from "./core/account.js?v=pyqrun2";
import { isPaidRoute } from "./ui/app-router.js?v=pyqrun2";
import { recoverPurchase, completeCheckoutReturn, verifyEntitlement } from "./core/entitlement.js?v=pyqrun2";
import { getOAuthError } from "./core/supabase.js?v=pyqrun2";
import { startCheckout } from "./ui/checkout.js?v=pyqrun2";
/* ------------------------------------------------------------- views --- */
import dashboardView from "./ui/views/dashboard.js?v=pyqrun2";
import syllabusView from "./ui/views/syllabus.js?v=pyqrun2";
import curriculumView from "./ui/views/curriculum.js?v=pyqrun2";
import subjectView from "./ui/views/subject.js?v=pyqrun2";
import chapterView from "./ui/views/chapter.js?v=pyqrun2";
import plannerView from "./ui/views/planner.js?v=pyqrun2";
import timerView from "./ui/views/timer.js?v=pyqrun2";
import FlashcardsView from "./features/revision/ui/flashcards-view.js?v=pyqrun2";
import QuestionsView from "./features/revision/ui/questions-view.js?v=pyqrun2";
import * as FlashcardActions from "./features/revision/ui/flashcards-view.js?v=pyqrun2";
import * as QuestionActions from "./features/revision/ui/questions-view.js?v=pyqrun2";
import revisionView from "./ui/views/revision.js?v=pyqrun2";
import analyticsView from "./ui/views/analytics.js?v=pyqrun2";
import calendarView from "./ui/views/calendar.js?v=pyqrun2";
import settingsView from "./ui/views/settings.js?v=pyqrun2";
import searchView from "./ui/views/search.js?v=pyqrun2";
import profileView from "./ui/views/profile.js?v=pyqrun2";
import pyqView from "./ui/views/pyq.js?v=pyqrun2";
import roadmapView from "./ui/views/roadmap.js?v=pyqrun2";
import accountView from "./ui/views/account.js?v=pyqrun2";
import welcomeView from "./ui/views/welcome.js?v=pyqrun2";
import authView from "./ui/views/auth.js?v=pyqrun2";
import usernameView from "./ui/views/username.js?v=pyqrun2";
import chooseSubjectsView from "./ui/views/chooseSubjects.js?v=pyqrun2";
import privacyView from "./ui/views/privacy.js?v=pyqrun2";
import termsView from "./ui/views/terms.js?v=pyqrun2";
import siteNoticeView from "./ui/views/site-notice.js?v=pyqrun2";
import boardExamsView, { BoardExamActions } from "./ui/views/boardExams.js?v=pyqrun2";
import { renderOnboarding } from "./ui/onboarding.js?v=pyqrun2";
import notesView from "./ui/views/notes.js?v=pyqrun2";

/* ------------------------------------------------------------- ui infra --- */
import { ui, shell } from "./ui/app-state.js?v=pyqrun2";
import { parseHash, gateTarget } from "./ui/app-router.js?v=pyqrun2";
import { renderNav } from "./ui/app-nav.js?v=pyqrun2";
import {
  ensureShell, shellFor, renderAccountGate,
} from "./ui/app-shell.js?v=pyqrun2";
import { openModal, closeModal, confirm } from "./ui/app-modals.js?v=pyqrun2";
import { toast } from "./ui/app-toasts.js?v=pyqrun2";
import { captureFocus, restoreFocus } from "./ui/app-focus.js?v=pyqrun2";
import { tickGlobalTimer, startClocks } from "./ui/app-clocks.js?v=pyqrun2";
import {
  hydrateRemoteSettings, scheduleSettingsPush, resetSettingsSync, remoteSettingsReady,
} from "./ui/app-settings-sync.js?v=pyqrun2";
import { connectNativeShell } from "./ui/app-native.js?v=pyqrun2";
import { renderFatal } from "./ui/app-fatal.js?v=pyqrun2";
import { initEvents } from "./ui/app-events.js?v=pyqrun2";
import { initSkin } from "./ui/app-skin.js?v=pyqrun2";
import { initDelight, resetDelight } from "./ui/app-delight.js?v=pyqrun2";
import { resetMoments } from "./ui/app-moments.js?v=pyqrun2";

/* --------------------------------------------------------------- boot ----- */
let revocationNotified = false;

/** Announce a Dodo-driven revocation once, however many checks notice it. */
function announceRevocation(result) {
  if (!result?.revoked || revocationNotified) return;
  revocationNotified = true;
  toast("That payment was refunded, so full access has ended.", "warn");
  renderRoute("account");
}

const ROUTES = {
  welcome: { view: welcomeView, title: "Welcome", crumb: "" },
  login: { view: authView, title: "Log in", crumb: "Account" },
  signup: { view: authView, title: "Create account", crumb: "Account" },
  "set-username": { view: usernameView, title: "Your profile", crumb: "Account" },
  "choose-subjects": { view: chooseSubjectsView, title: "Choose subjects", crumb: "Account" },
  dashboard: { view: dashboardView, title: "Dashboard", crumb: "Overview" },
  syllabus: { view: syllabusView, title: "My Syllabus", crumb: "Plan" },
  curriculum: { view: curriculumView, title: "Syllabus Map", crumb: "Plan" },
  subject: { view: subjectView, title: "Subject", crumb: "My Syllabus" },
  chapter: { view: chapterView, title: "Chapter", crumb: "My Syllabus" },
  planner: { view: plannerView, title: "Daily Planner", crumb: "Plan" },
  timer: { view: timerView, title: "Study Timer", crumb: "Do" },
  revision: { view: revisionView, title: "Revision Center", crumb: "Review" },
  flashcards: { view: FlashcardsView, title: "Flashcards", crumb: "Review" },
  "practice-questions": { view: QuestionsView, title: "Practice Questions", crumb: "Review" },
  notes: { view: notesView, title: "Doubts & Notes", crumb: "Capture" },
  analytics: { view: analyticsView, title: "Analytics", crumb: "Review" },
  pyq: { view: pyqView, title: "PYQ Insights", crumb: "Review" },
  profile: { view: profileView, title: "Profile & Streaks", crumb: "Progress" },
  calendar: { view: calendarView, title: "Calendar", crumb: "Plan" },
  "board-exams": { view: boardExamsView, title: "Board Exams", crumb: "Plan" },
  roadmap: { view: roadmapView, title: "What's New?", crumb: "System" },
  account: { view: accountView, title: "Account", crumb: "System" },
  settings: { view: settingsView, title: "Settings", crumb: "System" },
  search: { view: searchView, title: "Search", crumb: "Everything" },
  privacy: { view: privacyView, title: "Privacy Policy", crumb: "" },
  terms: { view: termsView, title: "Terms and Conditions", crumb: "" },
};

async function main() {
  // Looseleaf is the only design — apply it at boot.
  initSkin();
  try {
    await store.init();
  } catch (err) {
    renderFatal(err);
    return;
  }
  applyThemeAndMotion();
  // A brand-new install lands on the Welcome page. The tour starts once they
  // open the dashboard.
  if (!store.state.settings.onboarded && !location.hash) {
    location.hash = "#/welcome";
  }
  window.addEventListener("hashchange", () => {
    // `#main` (the skip link) and any other in-page anchor is not a route —
    // leave it to the browser so the link still jumps to the content.
    const h = location.hash;
    if (h && h !== "#/" && !h.startsWith("#/")) return;
    // Following a link inside the mobile drawer should close it.
    document.body.classList.remove("nav-open");
    document.querySelector('[data-act="sidebar-toggle"]')?.setAttribute("aria-expanded", "false");
    renderRoute("hash");
  });
  store.subscribe(() => {
    scheduleSettingsPush();
    renderRoute("store");
  });
  subscribeAccount(async () => {
    // The public header shows the signed-in identity, so rebuild it whenever
    // the account state changes. Never carry one student's unfinished profile
    // form into another session.
    resetDelight();
    resetMoments();
    if (!isSignedIn()) {
      ui.profileDraft = null;
      ui.subjectDraft = null;
      resetSettingsSync();
    }
    shell.mode = null;
    syncAccountProfile();
    if (isSignedIn() && account.ready) {
      // Reloading the study data must never strand the UI on a blank shell: if
      // a read fails, say so and still render so the student can retry.
      try {
        await store.reload();
      } catch (err) {
        console.error("[padhle] study data reload failed", err);
        toast("Could not load your saved data. Check your connection, then reload.", "err");
      }
    }
    if (isSignedIn() && account.ready && !remoteSettingsReady) {
      try { await hydrateRemoteSettings(); } catch { /* preferences are non-fatal */ }
    }
    renderRoute("account");
    // A captured payment whose activation was interrupted (expired session,
    // closed tab) finishes here without asking the student to pay again.
    if (isSignedIn() && account.ready && !hasPaidAccess()) {
      recoverPurchase().then(async (recovered) => {
        if (recovered === "auth") {
          toast("Your session expired. Sign in again to finish activating your payment.", "warn");
          try { await signOutAccount(); } catch { /* cleared locally regardless */ }
          location.hash = "#/login";
          return;
        }
        if (recovered) {
          toast("Found your payment — full access restored ✓", "ok");
          renderRoute("account");
        }
      });
    }
    // Dodo decides whether full access is still valid: a refund or a lost
    // dispute revokes it here, and a plan changed behind Dodo's back is fixed.
    // Never awaited: it re-reads the profile, which re-enters this subscriber.
    if (isSignedIn() && account.ready) {
      verifyEntitlement()
        .then(announceRevocation)
        .catch(() => { /* access checks are best-effort */ });
    }
  });
  renderRoute("boot");
  startClocks();
  connectNativeShell();
  initEvents();
  initDelight();

  // Restore the Supabase session before deciding which screen is allowed.
  // The gate renders a small loading state while this is in flight.
  initAccount()
    .then(async () => {
      // A rejected Google consent screen comes back as #error=…; surface it
      // instead of silently dropping the student on the welcome page.
      const oauthError = getOAuthError();
      if (oauthError) toast(oauthError, "err");
      // Dodo sends the customer back with ?payment_id=…&status=…; finish the
      // activation server-side before rendering the account screen.
      const checkoutReturn = await completeCheckoutReturn();
      if (checkoutReturn.state === "paid") {
        toast("Payment received — full access activated ✓", "ok");
        if (location.hash !== "#/account") location.hash = "#/account";
      } else if (checkoutReturn.state === "processing") {
        toast("Payment is processing. Access unlocks automatically once it settles.", "warn");
      } else if (checkoutReturn.state === "failed") {
        toast("That payment did not complete. Nothing was activated.", "err");
      } else if (checkoutReturn.state === "signin") {
        toast("Sign in to finish activating your payment.", "warn");
        location.hash = "#/login";
      } else if (checkoutReturn.state === "error") {
        toast(checkoutReturn.error || "Could not activate your payment. Press Restore access on the Account page.", "err");
      }
      // Dodo is authoritative on cold load too: a refund processed while the
      // student was away ends access here, before the dashboard renders.
      announceRevocation(await verifyEntitlement());
      await hydrateRemoteSettings();
      syncAccountProfile();
      renderRoute("account");
    })
    .catch((err) => {
      console.error("[padhle] account restore failed", err);
      renderRoute("account");
    });

  // Cookie consent banner — shown once per device, then remembered. It is a
  // static import (not a runtime `import()`) on purpose: Brave/Ungoogled
  // filter lists cancel lazily-fetched "cookie"/"consent" module URLs with
  // ERR_BLOCKED_BY_CLIENT, which silently removed the banner.
  showSiteNotice();
}

/** Show the one-time cookie notice, if this device has not answered it yet. */
function showSiteNotice() {
  try {
    if (localStorage.getItem("padhle.cookie-consent")) return;
    if (document.querySelector(".cookie-consent")) return;
    const html = siteNoticeView.render();
    if (!html) return;
    document.body.insertAdjacentHTML("beforeend", html);
    if (typeof siteNoticeView.mount === "function") siteNoticeView.mount();
  } catch (err) {
    // A blocked storage API must never stop the app from booting.
    console.warn("[padhle] cookie notice unavailable", err);
  }
}

/** Copy the Supabase profile into the local profile so every view agrees. */
function syncAccountProfile() {
  const p = account.profile;
  if (!p) return;
  const key = `${p.displayName}|${p.avatar}`;
  if (key === shell.syncedProfileKey) return;
  shell.syncedProfileKey = key;
  const s = store.state.settings;
  if (s.displayName !== p.displayName || s.avatar !== p.avatar) {
    store.setProfile({ displayName: p.displayName, avatar: p.avatar }).catch(() => {});
  }
}

/* -------------------------------------------------------------- router ---- */
function makeCtx(route) {
  return {
    store,
    ui,
    route,
    params: route.params,
    today: todayISO(),
    toast,
    confirm,
    openModal,
    closeModal,
    navigate(hash) {
      if (location.hash === hash) renderRoute("manual");
      else location.hash = hash;
    },
    rerender() { renderRoute("rerender"); },
    refresh() { renderRoute("refresh"); },
  };
}

/**
 * Renders a full-screen lock overlay over paid content for free (non-paid)
 * students. The nav bar and shell stay visible; only the tab content is
 * blurred with a big lock icon, skeleton placeholders (no real data), and an
 * upgrade CTA.
 */
function renderLockedView(routeName) {
  const routeLabels = {
    dashboard: "Dashboard",
    syllabus: "My Syllabus",
    curriculum: "Syllabus Map",
    subject: "Subject",
    chapter: "Chapter",
    planner: "Daily Planner",
    timer: "Study Timer",
    revision: "Revision Center",
    flashcards: "Flashcards",
    "practice-questions": "Practice Questions",
    notes: "Doubts & Notes",
    analytics: "Analytics",
    pyq: "PYQ Insights",
    calendar: "Calendar",
    "board-exams": "Board Exams",
    roadmap: "What's New?",
    search: "Search",
  };
  const label = routeLabels[routeName] || routeName;

  return `
  <div class="locked-view" data-locked-route="${esc(routeName)}">
    <div class="locked-backdrop" aria-hidden="true"></div>
    <div class="locked-glass">
      <div class="lock-icon">
        <svg viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">
          <path d="M22 22c0-5 6-9 14-9s14 4 14 9" stroke="currentColor" stroke-width="4" fill="none" stroke-linecap="round"/>
          <rect x="18" y="22" width="36" height="36" rx="6" ry="6" stroke="currentColor" stroke-width="3" fill="var(--ll-card)"/>
          <circle cx="36" cy="34" r="4" stroke="currentColor" stroke-width="2" fill="none"/>
          <path d="M32 38h8l-2 4h-4z" stroke="currentColor" stroke-width="2" fill="none"/>
        </svg>
      </div>
      <h2 class="locked-title">Upgrade to access <span class="locked-route">${esc(label)}</span></h2>
      <p class="locked-note">This feature is part of full access. Pay once — ₹199 — and unlock everything until 10 March 2027.</p>
      <button class="btn locked-btn" type="button" data-upgrade-pay>Buy full access →</button>
      <p class="locked-hint">Already paid? Sign in again or contact support.</p>
    </div>
  </div>
  `;
}

export function renderRoute(reason) {
  const requested = parseHash();
  let route = requested;
  const gate = gateTarget(requested.name);

  if (gate === "loading") {
    ensureShell("public", renderRoute);
    // The shell header renders before the account check finishes, and it has
    // live actions (theme toggle, sign out). Give them a context now instead
    // of leaving shell.ctx null, which crashed the first click.
    shell.ctx = makeCtx(requested);
    renderAccountGate();
    document.title = `Opening… · ${brand()}`;
    return;
  }
  if (gate && gate !== route.name) {
    const target = `#/${gate}`;
    if (location.hash !== target) {
      // Let the hashchange handler do the render so state and URL stay in step.
      location.hash = target;
      return;
    }
    route = { ...requested, name: gate, params: [] };
  }

  // Expose the current route to CSS. The pilot skin is global, but this lets a
  // future route-by-route rollout opt in (html[data-route="timer"] …).
  document.documentElement.setAttribute("data-route", route.name);

  ensureShell(shellFor(route.name), renderRoute);
  if (!shell.viewEl) return;
  const def = ROUTES[route.name] || ROUTES.dashboard;
  const view = def.view;

  ui._tagIndex = new Map(store.state.tags.map((t) => [t.label, t]));
  ui._tags = store.state.tags;
  if (route.name === "search" && route.query.get("q") !== null) {
    ui.q = route.query.get("q");
    // Keep the search input in sync when arriving via #/search?q=…
    const gs = document.getElementById("global-search");
    if (gs) gs.value = ui.q;
  }

  shell.ctx = makeCtx(route);
  const snap = captureFocus();

  if (typeof shell.cleanupView === "function") { try { shell.cleanupView(); } catch { /* ignore */ } }

  shell.cleanupView = null;

  // Lock paid content for free (non-paid) students BEFORE rendering the view:
  // the nav bar and shell stay visible behind the glassfrost overlay, and the
  // tab content is never touched. No one is forced through set-username or
  // subject selection first — those stay reachable from Settings / Account.
  const paid = hasPaidAccess();
  if (!paid && isPaidRoute(route.name)) {
    shell.viewEl.innerHTML = renderLockedView(route.name);
    // Wire the upgrade button inside the locked overlay.
    const btn = shell.viewEl.querySelector('[data-upgrade-pay]');
    if (btn && !btn.dataset.upgradeWired) {
      btn.dataset.upgradeWired = "1";
      btn.addEventListener("click", async () => {
        const prev = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Opening checkout…";
        try {
          await startCheckout({
            receipt: "padhle-locked",
            onPaid: () => renderRoute("account"),
          });
        } catch (err) {
          toast(err?.message || "Could not start the payment. Try again.", "err");
        } finally {
          btn.disabled = false;
          btn.textContent = prev;
        }
      });
    }
    // Skip view.mount for locked routes — no real data or interactions.
    updateChrome(route, def);
    applyThemeAndMotion();
    renderNav();
    restoreFocus(snap);
    if (reason === "hash") {
      window.scrollTo({ top: 0, left: 0 });
      if (shell.viewEl) shell.viewEl.scrollTop = 0;
    }
    tickGlobalTimer();
    syncOnboarding();
    return;
  }

  let html = "";
  try {
    html = view.render(shell.ctx);
  } catch (err) {
    console.error("[padhle] view failed to render", err);
    html = `<section class="card"><h2>This page hit an error</h2>
      <p class="muted">The rest of your data is safe. ${esc(err?.message || "Unknown error")}</p>
      <div class="row gap-2"><a class="btn primary" href="#/dashboard">Back to the dashboard</a>
      <button class="btn" data-act="theme-toggle">Toggle theme</button></div></section>`;
  }

  shell.viewEl.innerHTML = html;

  // Route changes get a short entrance; data updates inside a route (a tick, a
  // filter keystroke, a re-render) must never replay it. Keeping this here means
  // every view benefits without touching individual view modules.
  const quietRender = reason === "store" || reason === "filter" || reason === "rerender" || reason === "refresh" || reason === "search";
  if (shell.viewEl) {
    shell.viewEl.classList.remove("route-enter");
    if (!quietRender) {
      // Force a reflow so the class change restarts the animation even when the
      // container is reused. (A no-op in jsdom, where offsetWidth is 0.)
      void shell.viewEl.offsetWidth;
      shell.viewEl.classList.add("route-enter");
    }
  }

  if (typeof view.mount === "function") {
    try { shell.cleanupView = view.mount(shell.ctx) || null; } catch (err) { console.error("[padhle] mount failed", err); }
  }

  updateChrome(route, def);
  applyThemeAndMotion();
  renderNav();
  restoreFocus(snap);
  if (reason === "hash") {
    // The app shell scrolls inside #main, not the window, so reset both.
    window.scrollTo({ top: 0, left: 0 });
    if (shell.viewEl) shell.viewEl.scrollTop = 0;
  }
  tickGlobalTimer();
  syncOnboarding();
}

function updateChrome(route, def) {
  const titleEl = document.querySelector("[data-title]");
  const crumbEl = document.querySelector("[data-crumb]");
  let title = def.title;
  let crumb = def.crumb || "";
  if (route.name === "subject") {
    const s = store.subject(route.params[0]);
    title = s ? s.name : "Subject not found";
    crumb = "My Syllabus";
  } else if (route.name === "chapter") {
    const c = store.chapter(route.params[0]);
    const s = c ? store.subject(c.subjectId) : null;
    title = c ? c.name : "Chapter not found";
    crumb = s ? `My Syllabus · ${s.short || s.name}` : "My Syllabus";
  } else if (route.name === "planner") {
    const date = route.params[0];
    if (date) crumb = `Planner · ${date}`;
  } else if (route.name === "search") {
    title = ui.q ? `Search: “${ui.q}”` : "Search";
  }
  if (titleEl) titleEl.textContent = title;
  if (crumbEl) crumbEl.textContent = crumb;
  document.title = route.name === "welcome" ? `${brand()} — ${TAGLINE}` : `${title} · ${brand()}`;
}

function applyThemeAndMotion() {
  const s = store.state.settings;
  const theme = s.theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.reduceMotion = s.reduceMotion ? "true" : "false";
  // Keep the mobile browser chrome in step with the desk colour.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#a8c8bb" : "#232a24");
  // Inside the Android app, keep the system bars the same colour as the shell
  // so the status bar does not read as a seam. No-op in a browser.
  nativeTheme(theme);
}

/* ----------------------------------------------------------- onboarding --- */
/**
 * Show the welcome tour only while `settings.onboarded` is false. It lives outside
 * `#main` so it can cover the whole app without fighting the router, and it is
 * re-rendered from the store, so finishing it (or any settings change) hides it.
 */
function syncOnboarding() {
  let root = document.getElementById("onboarding-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "onboarding-root";
    document.body.appendChild(root);
  }
  // Never cover the landing/auth/setup screens. The tour belongs to the app.
  if (!shell.ctx || shell.mode !== "app" || store.state.settings.onboarded) {
    if (root.childElementCount) root.innerHTML = "";
    document.body.classList.remove("onb-open");
    return;
  }
  document.body.classList.add("onb-open");
  root.innerHTML = renderOnboarding(shell.ctx);
}

const booted = main();

// exported for the jsdom integration test
export { booted, ui, parseHash };
