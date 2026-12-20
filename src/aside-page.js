// Runs in the driver's Aside or Chromium session. The driver supplies
// request as JSON data with this program, which checks the account and defines
// gemination.prepare, gemination.submit and gemination.finish. Submit checks
// composer readiness and the requested picker before the driver rereads the
// shared cooldown; the driver passes the time that read goes stale, and a
// replacement sends only before it. Gemini starts answering after the call
// that sent the prompt returns, so submit leaves the tabs open for finish.
//
// The driver stops at 115 s and Aside stops each call at 120 s. The driver
// gives the reply 110 s from its own start, with time left to restore the
// picker and close the tab even if connection and setup took time.
//
// Gemini Web sometimes accepts a prompt and shows its stop button without ever
// starting a reply. At the later of 40 s after sending and the minimum send
// interval, finish may ask for a resend if there is no chat ID or response,
// at least 45 s remain, and request.allowResend is true. It keeps the
// tab open. Prepare checks the first chat before and after opening a new tab.
// Submit checks again before sending. If the first chat has started, finish
// reads that reply. Otherwise the resend must leave 30 s to answer. Once the
// replacement has sent, finish reads the first chat whose reply completes and
// verifies; the original wins a tie.
//
// The model picker belongs to the account, so all its tabs show the same
// checked mode. request.webModel names a listed mode by its data-mode-id and
// label. Preparation checks that mode before and after filling the prompt.
// Submit can reselect a changed preference up to three times across the request
// and checks the picker again in the document that sends the prompt. A picker
// mismatch stops the send with web_model_mismatch. When the request ends (or
// before releasing the submission slot for a parallel request), the
// account's previous mode is put back unless the account is no longer shown or
// the user checked another mode meanwhile. A request whose Send was never
// clicked puts it back in its own tab at the address where it changed the
// picker, and a continuation in its saved chat. A fresh chat whose Send may
// have been clicked, including one whose send result was lost or cancelled,
// touches no chat: it opens one more tab at the account's chat root and puts
// the choice back there, in the document that tab's first read checks, then
// closes it. After Google's refusal nothing is put back. A configured default
// ID is resolved to its picker label before using the same selection checks.
// Continuations also preserve the preference from before opening the saved chat.
//
// A mode that offers thinking levels shows a thinking level row in the picker;
// clicking it opens a submenu of levels with one selected. The reply frame
// adds the levels of the checked mode when that submenu could be read, and an
// empty list when the mode has no such row. request.webModel.thinking names a
// level of the requested mode: submit selects it after the mode and sends only
// when the reopened submenu shows it selected. When the request ends, the
// account's previous level is put back, then its previous mode, each only
// while the request's choice is still in place.
const restorationBudget = 4_000;
// A late Escape may use part of the cleanup window. Reserve the rest for
// restoring the account’s original thinking level and model.
const pickerDismissalGrace = 500;
const restorationDeadline = request.driverDeadline - 1_000;
// A fresh chat that selects a mode puts the account's choice back after its
// reply in a new tab, which loads a page first, so it reserves this time.
const rootRestorationBudget = 15_000;
const restoresAtRoot = !request.continuation && Boolean(request.webModel || request.defaultModeId);
const replyDeadline = restorationDeadline - (restoresAtRoot ? rootRestorationBudget : restorationBudget);
let actionDeadline = replyDeadline;
const resendDecisionDelay = Math.max(40_000, request.minSendIntervalMs ?? 0);
const resendDecisionMargin = 45_000;
const resendSendMargin = 30_000;
// One bounded read of a chat that is not being waited on, such as the
// original's eligibility check or a check for Google's challenge, gets this
// time. A replacement's Send uses the freshness limit the host passes instead.
const finalReadBudget = 1_000;
// While two chats race, the chosen one's whole reply read (completion mark,
// Stop button, account link and the reply evaluation) gets this time. A chat
// already marked complete answers each of those few document calls in well
// under a second, so two seconds is a wide margin that still leaves the other
// chat nearly all of its time to verify.
const candidateReadBudget = 2_000;
// Gemini renders a fresh chat's conversation again as it assigns its ID. A
// reply read that finds the request's response missing meanwhile waits for it
// to be attached again, for at most settleBudget and never past its deadline,
// and reads again.
const settleBudget = 3_000;
// The form UI renders adjacent section turns; older chats use custom elements.
// Locators and the isolated document use the same turn order, including on resume.
const querySelector = 'user-query, section[data-test-id="user-query"]';
const responseSelector = 'model-response, section[data-test-id="model-response"]';
const sectionBody = '[data-model-response-turn-id]';
// A settled section may wrap its sole turn body in a layout container.
const settledBody = 'section[data-test-id="model-response"][data-turn-status="settled"] ' + sectionBody;
const replyComplete = 'model-response .response-footer.complete, ' + settledBody;
const sendButton = ':is([data-test-id="send-button-container"] .send-button.has-input.submit button, form button[data-test-id="send-button"]):enabled:not([aria-disabled="true"])';
const stopButton = /^(?:Stop(?: generating| response)?|(?:대답|답변|응답|생성|모델)\s*(?:생성\s*)?(?:중지|멈추기)|停止(?:回應|回答|生成)?)$/i;
// A dedicated Chromium profile has one login, at /u/0. The slot is only
// a route: the visible account and the document that clicks Send prove identity.
async function asideAccountId() {
  const matches = (await googleAccounts.list()).filter(account => account.email.trim().toLowerCase() === request.email);
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0].accountId) || matches[0].accountId < 0) {
    throw new Error("account_unavailable");
  }
  return matches[0].accountId;
}
const accountId = request.dedicatedProfile ? 0 : await asideAccountId();
const accountPath = "/u/" + accountId + "/app";
const chatRoot = "https://gemini.google.com" + accountPath;
const continuation = request.continuation;
const bindEditor = Boolean(request.dedicatedProfile || continuation || request.includeConversation || request.defaultModeId);
if (continuation && (!/^[A-Za-z0-9_-]{1,128}$/.test(continuation.id) ||
    typeof continuation.id !== "string" || !Number.isInteger(continuation.turns) ||
    continuation.turns < 1 || continuation.turns > 128 || !/^[a-f0-9]{64}$/.test(continuation.replyHash))) {
  throw new Error("conversation_mismatch");
}
let savedHref;
let prepared = false;
let wanted = request.webModel;
let cancelled = false;
let googleSorry = false;
let pageScriptsBlocked = false;
let usingSnapshots = false;
let snapshotUnsafe = false;
// The step the request has reached. A submit failure that is none of the
// page's reasons reports it with the original error.
let step = "load";
// The first comparison that found another conversation and the step it ran
// in. The driver's cleanup reports both after a conversation_mismatch. The
// names are fixed, so no page content reaches them.
let mismatchCheck;
let mismatchStep;
function conversationMismatch(check) {
  if (!mismatchCheck) {
    mismatchCheck = check;
    mismatchStep = step;
  }
  return new Error("conversation_mismatch");
}
// The page's own name for a comparison, or a fixed one when it names none.
function pageMismatch(result, fallback) {
  return conversationMismatch(typeof result.check === "string" && /^[a-z_]{1,48}$/.test(result.check) ? result.check : fallback);
}
let snapshotTurn;
let pendingHistoryEditor;
let readyTab;
let reselections = 0;
let modelSelected = false;
let cleanup;
const closedTabs = new Set();
// Each owned tab can move from the chat root to its first assigned ID. Any
// observation, of the tab handle or the document, pins the first ID it sees;
// a later other ID, or a document at the root after one, is refused. A
// replacement tab has its own conversation.
const replyChatIds = new WeakMap();
let tab;
// While a fresh chat's choices are put back at the chat root, tab is the
// cleanup tab there and heldTab the request's own tab.
let heldTab;
let stalled;
// After a replacement has sent, both chats hold this prompt. Each chat in the
// race stays open until a reply is verified or the request ends.
let raced = [];
// The tabs opened for the request's chats, which the submit frame reports.
// The cleanup tab at the chat root is not one of them.
let navigations = 0;
let sentAt;
// Set once a send action is issued to its document. A result that shows the
// document did not click Send clears it; a lost or cancelled result leaves it
// set.
let sendStarted = false;
let canResend = !continuation && request.allowResend === true;
// The modes listed for the current chat, and the mode and level to put back.
let models;
// A native receipt requires readable picker settings for this tab's run.
let canResume = false;
let restore;
let changingPreference;
let restoring;
let savedPreference;
// Set once the host reports a shared Google cooldown.
let sharedCooldown = false;

function active(forRestore = false) {
  if (googleSorry) throw new Error("google_sorry");
  if (snapshotUnsafe || (pageScriptsBlocked && !usingSnapshots)) throw new Error("aside_scripts_blocked");
  if (cancelled && !forRestore) throw new Error("browser_cancelled");
}

async function closeOwned(chat) {
  if (!chat || closedTabs.has(chat)) return;
  closedTabs.add(chat);
  await closeTab(chat);
}

// Google answers unusual traffic from a network with its /sorry/ page instead
// of Gemini. The program never interacts with that page: it throws
// google_sorry, and the gateway stops every account on the machine for a
// cooldown.
function checkGooglePage(href) {
  const url = new URL(href);
  if (/^(?:www\.)?google\.[a-z.]+$/.test(url.hostname) && url.pathname.startsWith("/sorry")) {
    googleSorry = true;
    throw new Error("google_sorry");
  }
}

// Exact URLs bind saved chats and editors. Restoration at the chat root binds
// the document the cleanup tab's first read checks: its exact address there,
// and the token that document holds, which checkBoundDocument compares.
function checkAddress(href, freshChat, expectedLocation = savedHref) {
  checkGooglePage(href);
  const url = new URL(href);
  const chatRoot = accountId === 0 && /^\/app(?:\/|$)/.test(url.pathname) ? "/app" : accountPath;
  const correctPath = url.pathname === chatRoot || ((!freshChat || expectedLocation) && url.pathname.startsWith(chatRoot + "/"));
  if (url.origin !== "https://gemini.google.com" || !correctPath) throw new Error("account_mismatch");
  if (!expectedLocation) return;
  if (href !== (typeof expectedLocation === "string" ? expectedLocation : expectedLocation.root)) {
    throw conversationMismatch("address_changed");
  }
}

// A document read in the cleanup tab must be the document bound at the root:
// a reload, another document or a navigation of it holds no matching token.
function checkBoundDocument(read, location) {
  if (location?.watch) {
    snapshotRequire(usingSnapshots && !location.watch.changed && read.href === location.root);
    return;
  }
  if (typeof location?.root === "string" && read.rootToken !== location.token) throw conversationMismatch("root_document_changed");
}

function chatIdFromPath(url) {
  const root = accountId === 0 && url.pathname.startsWith("/app/") ? "/app" : accountPath;
  const suffix = url.pathname.slice(root.length + 1);
  return url.pathname.startsWith(root + "/") && /^[A-Za-z0-9_-]{1,128}$/.test(suffix) ? suffix : undefined;
}

function savedChatId(href) {
  const url = new URL(href);
  return !url.search && !url.hash ? chatIdFromPath(url) : undefined;
}

// Pins the first chat ID any observation of this tab sees. A pinned ID only
// narrows where a reply or restoration may act; it never proves that a chat
// shows the request's turn.
function observeReplyAddress(chat, href, fromDocument) {
  checkAddress(href, false);
  if (snapshotTurn?.href && href !== snapshotTurn.href) throw new Error("aside_scripts_blocked");
  const url = new URL(href);
  const id = chatIdFromPath(url);
  const assigned = replyChatIds.get(chat);
  if (!id) {
    checkAddress(href, true);
    // The tab handle can still report the root after the DOM acquired an ID.
    if (fromDocument && assigned) throw conversationMismatch("reply_address_root");
  } else if (assigned && id !== assigned) {
    throw conversationMismatch("reply_address_changed");
  } else {
    replyChatIds.set(chat, id);
  }
  return id;
}

async function chatStarted(chat, deadline) {
  const state = await inspectChat("progress", deadline, chat);
  if (state.turns || state.generating || chatIdFromPath(new URL(state.href))) return true;
  if (bindEditor && !state.sent) throw conversationMismatch("turn_not_sent");
  return false;
}

const accountSelector = sidebarAccount + ", " + headerAccount;

// Limit each control read so a disappearing label cannot use up the whole turn.
const accountObservationMs = 750;

// A narrow window can keep a hidden sidebar in the document. Wait for the
// first visible control, then check every visible account before continuing.
function visibleAccounts(chat, selector) {
  const links = chat.locator(selector);
  return links.filter ? links.filter({ visible: true }) : links;
}

function firstVisibleAccount(chat, selector = accountSelector) {
  const links = chat.locator(selector);
  return links.filter ? links.filter({ visible: true }).nth(0) : links;
}

async function accountLabelAt(chat, deadline, settleUntil) {
  const sidebar = visibleAccounts(chat, sidebarAccount);
  const header = visibleAccounts(chat, headerAccount);
  // Older locator adapters can only wait on the original sidebar link.
  if (!header.filter) return readAccountLocatorLabel(sidebar, deadline, chat, settleUntil);
  const nested = chat.locator('user-query #gb, model-response #gb, section[data-test-id="user-query"] #gb, section[data-test-id="model-response"] #gb, message-content #gb, rich-textarea #gb, [role="textbox"] #gb');
  const counts = () => withinDeadline(() => Promise.all([sidebar.count(), header.count()]), deadline);
  // The visible control can change between count and getAttribute. Bound each
  // observation and retry only when the layout actually changed.
  for (;;) {
    const [sideCount, topCount] = await counts();
    if (sideCount > 1 || topCount > 1) throw new Error("account_mismatch");
    if (!sideCount && !topCount) {
      await beforeDeadline(timeout => firstVisibleAccount(chat).waitFor({ state: "visible", timeout }), deadline, chat);
      continue;
    }
    if (topCount && await withinDeadline(() => nested.count(), deadline)) throw new Error("account_mismatch");
    let label;
    try {
      for (const [control, count] of [[sidebar, sideCount], [header, topCount]]) {
        if (!count) continue;
        const settling = sideCount && topCount ? undefined : settleUntil;
        label = await readAccountLocatorLabel(control, deadline, chat, settling, control === header);
        checkLabel(label);
      }
    } catch (error) {
      if (error?.message !== "browser_timeout") throw error;
      remainingTime(deadline);
      const [side, top] = await counts();
      if (sideCount === side && topCount === top) throw error;
      continue;
    }
    const [side, top] = await counts();
    if (sideCount === side && topCount === top) return label;
  }
}

// Throws account_mismatch unless the account link's label names this account.
function checkLabel(label) {
  const address = label?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1];
  if (address?.toLowerCase() !== request.email) throw new Error("account_mismatch");
}

// A tab the request just opened can show another account, or no address, on its
// account link before it names the signed-in account. Before anything is entered
// there, wait within the account window for a link whose label ends with this
// account's address (or exposes aria-labelledby so readAccountLocatorLabel can
// settle its text targets). Google shows addresses in lower case; another case
// only waits out the window before the case-insensitive check. A link that
// never names this account still ends the request with account_mismatch.
async function settleAccountLink(until, deadline) {
  const address = ("(" + request.email + ")").replace(/["\\]/g, "\\$&");
  const sidebar = `:is(${sidebarAccount}):is([aria-label$="${address}"], [aria-label*="${address},"], [aria-labelledby])`;
  const top = headerAccount + `[aria-label*="${address}"]`;
  const named = firstVisibleAccount(tab, sidebar + ", " + top);
  const wait = Math.min(until - Date.now(), remainingTime(deadline));
  if (wait <= 0) return false;
  try {
    await named.waitFor({ state: "visible", timeout: wait });
    return true;
  } catch (error) {
    if (!isTimeout(error)) throw error;
    checkGooglePage(tab.url());
    remainingTime(deadline);
    return false;
  }
}

// Resolves the account link's accessible label from aria-label and WAI-ARIA
// aria-labelledby, ignoring any labelledby targets inside user/assistant turns
// or the composer, and rejecting conflicting email addresses.
async function readAccountLocatorLabel(account, deadline, chat, settleUntil, header = false) {
  // Re-resolve a moved control rather than waiting out the entire request on
  // its old locator. Hydrating a label still has the full account window.
  const attribute = name => beforeDeadline(timeout => account.getAttribute(name, {
    timeout: account.filter ? Math.min(accountObservationMs, timeout) : timeout,
  }), deadline, chat);
  let direct = await attribute("aria-label");
  if (!account.filter && direct) {
    const identity = accountIdentity(direct, [], header);
    if (identity.label || identity.conflict) return identity.label;
  }
  const unsafeScope = id => 'section[data-test-id="user-query"] [id="' + id + '"], section[data-test-id="model-response"] [id="' + id + '"], user-query [id="' + id + '"], model-response [id="' + id + '"], message-content [id="' + id + '"], rich-textarea [id="' + id + '"], [role="textbox"] [id="' + id + '"]';
  const resolveOnce = async () => {
    const rawIds = await attribute("aria-labelledby");
    const ids = typeof rawIds === "string" && rawIds !== direct
      ? rawIds.trim().split(/\s+/).filter(id => /^[\w:-]+$/.test(id))
      : [];
    const parts = [];
    for (const id of ids) {
      const item = chat.locator('[id="' + id + '"]');
      if (typeof item.textContent !== "function") continue;
      if (await withinDeadline(() => item.count(), deadline) !== 1) continue;
      if (await withinDeadline(() => chat.locator(unsafeScope(id)).count(), deadline) !== 0) continue;
      const text = ((await beforeDeadline(timeout => item.textContent({ timeout: Math.min(accountObservationMs, timeout) }), deadline, chat)) ?? "").replace(/\s+/g, " ").trim();
      if (text) parts.push(text);
    }
    return accountIdentity(direct, parts, header);
  };
  let observed = await resolveOnce();
  while (settleUntil !== undefined && !observed.conflict && observed.email !== request.email) {
    const wait = Math.min(100, settleUntil - Date.now(), remainingTime(deadline));
    if (wait <= 0) break;
    await new Promise(resolve => setTimeout(resolve, wait));
    checkGooglePage(chat.url());
    remainingTime(deadline);
    direct = await attribute("aria-label");
    observed = await resolveOnce();
  }
  return observed.label;
}

// settle is for the first check in a tab the request just opened, before any
// input. Every later check reads the label once.
async function verifyAccount(freshChat, expectedHref = savedHref, deadline = actionDeadline, settle = false) {
  const until = Date.now() + 12_000;
  checkAddress(tab.url(), freshChat, expectedHref);
  const account = firstVisibleAccount(tab);
  await beforeDeadline(timeout => account.waitFor({ state: "visible", timeout: freshChat || settle ? Math.min(12_000, timeout) : timeout }), deadline);
  let settled = false;
  if (settle) {
    settled = await settleAccountLink(until, deadline);
    checkAddress(tab.url(), freshChat, expectedHref);
  }
  // A named-link wait can consume the window. Still classify an already
  // loaded wrong account without giving a vanished control the reply budget.
  const readBy = settle ? until + accountObservationMs : until;
  const label = await accountLabelAt(tab, freshChat || settle ? Math.min(readBy, deadline) : deadline, settle && settled ? until : undefined);
  checkLabel(label);
}

// Google can show its challenge inside the Gemini document as well as on its
// /sorry/ page. Nothing is sent from, or recovered past, a document showing one.
const challengeSelector = 'iframe[src*="recaptcha"], #captcha-form, form[action*="sorry"]';

// Locator evaluations use Aside's isolated world. Read and write the document's
// bindings there too so picker reads, editor history and Send see the same values.
const isolatedWorld = { world: "isolated" };

// Read a document's address, account and any visible challenge without
// waiting for a locator. A visible challenge stops the request.
async function readDocument(chat, deadline) {
  if (usingSnapshots) return withinDeadline(() => snapshotIdentity(chat, deadline), deadline);
  const current = await beforeDeadline(() => evaluateBeforeDeadline(() => chat.evaluate(selector => {
    const label = readDocumentAccount(document);
    const challenge = Array.from(document.querySelectorAll(selector)).some(node => node.isConnected && node.ownerDocument === document &&
      !node.closest('[aria-hidden="true"], [inert]') && getComputedStyle(node).visibility === "visible" &&
      Array.from(node.getClientRects()).some(rect => rect.width > 0 && rect.height > 0));
    return { href: location.href, label, challenge };
  }, challengeSelector, isolatedWorld), deadline), deadline, chat);
  if (current.challenge) {
    googleSorry = true;
    throw new Error("google_sorry");
  }
  return current;
}

async function verifyDispatchAccount(freshChat = true, expectedLocation = savedHref, deadline = actionDeadline) {
  const current = await readDocument(tab, deadline);
  checkAddress(current.href, freshChat, expectedLocation);
  checkLabel(current.label);
  remainingTime(deadline);
  return current.href;
}

function isTimeout(error) {
  return /time(?:d )?out/i.test(String(error?.message));
}

function remainingTime(deadline = actionDeadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("browser_timeout");
  return remaining;
}

// Gemini's reply waits share the remaining budget: run gets the milliseconds
// left. A timeout is reported as browser_timeout so the gateway can answer 504
// instead of a generic failure.
async function beforeDeadline(run, deadline = actionDeadline, chat = tab) {
  try {
    return await run(remainingTime(deadline));
  } catch (error) {
    if (isTimeout(error)) {
      checkGooglePage(chat.url());
      throw new Error("browser_timeout");
    }
    throw error;
  }
}

// Aside refuses page scripts while a page it filled is open. Daemon builds word
// the refusal differently. Each starts "Page evaluation is unavailable" and
// names the snapshot and locator remedy.
const scriptRefusal = /^Page evaluation is unavailable .*\bUse page snapshots and locators\./s;

// Aside does not take an evaluation timeout. Bound the wait so cleanup can
// still run. An action also checks its deadline inside the document.
async function evaluateBeforeDeadline(run, deadline = actionDeadline) {
  if (pageScriptsBlocked) throw new Error("aside_scripts_blocked");
  try {
    return await withinDeadline(run, deadline);
  } catch (error) {
    if (!scriptRefusal.test(error?.message)) throw error;
    // These operations verify the turn in its own document. An accessibility
    // ref identifies a control, not the new turn or its original Markdown.
    pageScriptsBlocked = true;
    canResend = false;
    throw new Error("aside_scripts_blocked");
  }
}

async function withinDeadline(run, deadline = actionDeadline) {
  let timer;
  try {
    const timeout = remainingTime(deadline);
    return await Promise.race([
      run(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser_timeout")), timeout); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const modeMenu = '[data-test-id="bard-mode-menu-button"]';
const modeItems = '[role="menuitemradio"][data-mode-id]';
const checkedMode = modeItems + '[aria-checked="true"]';
const periodicPanel = 'compact-periodic-picker, .compact-periodic-picker, [data-test-id="compact-periodic-picker"]';
const levelRow = '.cdk-overlay-pane [value="thinking_level"]';
function pickerTimeout(deadline = actionDeadline) {
  const end = cancelled ? Math.min(deadline, actionDeadline) : deadline;
  return Math.min(5_000, remainingTime(end));
}

// Cleanup input must be delivered by the same document read that verifies it.
// Even a mounted element can change accounts without navigating.
async function pickerInput(selector, location, deadline, input, forRestore) {
  if (googleSorry) throw new Error("google_sorry");
  if (usingSnapshots) {
    const role = selector === modeMenu ? "button" : selector === levelRow ? "menuitem" : "menuitemradio";
    const expected = location ?? savedHref ?? snapshotTurn?.href ?? tab.url();
    return withinDeadline(() => snapshotAction(tab, { selector, role, forRestore }, input, expected, deadline), deadline);
  }
  if (pageScriptsBlocked) throw new Error("aside_scripts_blocked");
  const locator = tab.locator(selector);
  const timeout = selector === modeMenu && !forRestore ? Math.min(7_500, remainingTime(deadline)) : pickerTimeout(deadline);
  if (typeof location?.root !== "string") {
    if (input === "Escape") await locator.press(input, { timeout });
    else await locator.click({ timeout });
    return;
  }
  const until = Date.now() + timeout;
  const state = await evaluateBeforeDeadline(() => locator.evaluate((node, expected) => {
    const page = node.ownerDocument;
    const view = page.defaultView;
    const label = readDocumentAccount(page);
    const state = { href: page.location.href, account: label };
    if (Array.from(page.querySelectorAll(expected.challenge)).some(item => item.isConnected && item.ownerDocument === page &&
        !item.closest('[aria-hidden="true"], [inert]') && view?.getComputedStyle(item).visibility === "visible" &&
        Array.from(item.getClientRects()).some(rect => rect.width > 0 && rect.height > 0))) return { ...state, challenge: true };
    const email = state.account?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1];
    const bound = page[Symbol.for("gemination.rootRestoration")];
    if (email?.toLowerCase() !== expected.email || !node.isConnected || view?.document !== page || state.href !== expected.root ||
        !bound || bound.moved || bound.token !== expected.token) return state;
    // Only the unobscured control may handle the event, including Escape.
    const rect = node.getBoundingClientRect();
    const hit = page.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!node.contains(hit) || node.disabled || node.getAttribute("aria-disabled") === "true") return state;
    if (Date.now() >= expected.deadline) return { ...state, expired: true };
    if (expected.input === "Escape") {
      node.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true,
      }));
    } else node.click();
    return { ...state, delivered: true };
  }, { email: request.email, root: location.root, token: location.token, challenge: challengeSelector, input, deadline: until }), until);
  if (state.challenge) {
    googleSorry = true;
    throw new Error("google_sorry");
  }
  checkAddress(state.href, false, location);
  checkLabel(state.account);
  if (state.expired) throw new Error("browser_timeout");
  if (!state.delivered) throw conversationMismatch("picker_document_changed");
}

// Collect only control state, never the chat, account label or covering element's text.
async function inspectPicker(deadline) {
  return evaluateBeforeDeadline(() => tab.evaluate(({ button, panel }) => {
    const buttons = document.querySelectorAll(button);
    const node = buttons.length === 1 ? buttons[0] : null;
    const visible = el => getComputedStyle(el).visibility === "visible" &&
      Array.from(el.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
    const periodic = Array.from(document.querySelectorAll(panel)).some(visible);
    if (!node) return { count: buttons.length, periodic };
    const box = node.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      count: 1, periodic, visible: visible(node), disabled: Boolean(node.disabled) || node.getAttribute("aria-disabled") === "true",
      hit: !hit ? "none" : node.contains(hit) ? "button" : hit.closest(".cdk-overlay-pane") ? "overlay" : "other",
    };
  }, { button: modeMenu, panel: periodicPanel }, isolatedWorld), deadline);
}

async function openPicker(deadline = actionDeadline, location, forRestore) {
  const checked = tab.locator(checkedMode);
  const alreadyOpen = await withinDeadline(() => checked.isVisible(), deadline);
  if (alreadyOpen || forRestore || usingSnapshots) {
    if (!alreadyOpen) await pickerInput(modeMenu, location, deadline, "click", forRestore);
    await checked.waitFor({ state: "visible", timeout: pickerTimeout(deadline) });
    return checked;
  }

  // Retry only opening the menu. A timed-out click may already have opened it.
  const expected = location ?? savedHref ?? tab.url();
  const end = Math.min(deadline, Date.now() + 15_000);
  for (let attempt = 1; attempt <= 2; attempt++) {
    active();
    let clicked = false;
    try {
      await pickerInput(modeMenu, location, end, "click", false);
      clicked = true;
      await checked.waitFor({ state: "visible", timeout: pickerTimeout(end) });
      return checked;
    } catch (error) {
      if (!isTimeout(error)) throw error;
      active();
      checkAddress(tab.url(), false, expected);
      remainingTime(deadline);
      const state = await inspectPicker(Math.min(deadline, Date.now() + finalReadBudget));
      if (await withinDeadline(() => checked.isVisible(), deadline)) return checked;
      // A normal menu that was dismissed is handled by readPicker's own checks.
      if (clicked && !state.periodic) throw error;
      if (attempt === 2 || Date.now() >= end || (!state.periodic && state.count !== 1)) {
        const failure = new Error(state.count === 1 ? "browser_timeout" : "web_model_mismatch");
        failure.picker = { ...state, attempt };
        throw failure;
      }
      await verifyDispatchAccount(false, expected, end);
      active();
      if (state.periodic) {
        const panel = tab.locator(periodicPanel);
        await panel.press("Escape", { timeout: pickerTimeout(end) });
        await panel.waitFor({ state: "hidden", timeout: pickerTimeout(end) });
        await verifyDispatchAccount(false, expected, end);
      }
      if (await withinDeadline(() => checked.isVisible(), end)) return checked;
    }
  }
}

// Closes the open picker.
async function closePicker(deadline, location, forRestore) {
  checkGooglePage(tab.url());
  const checked = tab.locator(checkedMode);
  if (!(await withinDeadline(() => checked.isVisible(), deadline))) return false;
  try {
    await pickerInput(checkedMode, location, deadline, "Escape", forRestore);
    await checked.waitFor({ state: "hidden", timeout: pickerTimeout(deadline) });
    return true;
  } catch (error) {
    checkGooglePage(tab.url());
    if (!isTimeout(error) || await withinDeadline(() => checked.isVisible(), deadline)) throw error;
    return false;
  }
}

// Opens the thinking level submenu of the checked mode in the open picker and
// reads its levels in menu order. A mode without the row has no levels. The
// row names its submenu by ID; any other ID would change the selector. Like
// modes, levels are menuitemradio items whose name is the .label of their
// .label-container; the .sublabel beside it describes the item.
async function openLevels(deadline, location, forRestore) {
  const row = tab.locator(levelRow);
  if (!(await withinDeadline(() => row.count(), deadline))) return { levels: [] };
  const menu = await row.getAttribute("aria-controls", { timeout: pickerTimeout(deadline) });
  if (!/^[\w-]+$/.test(menu ?? "")) throw new Error("web_model_mismatch");
  const items = tab.locator('[id="' + menu + '"] [role="menuitemradio"]');
  const first = items.nth(0);
  if (!(await withinDeadline(() => first.isVisible(), deadline))) {
    await pickerInput(levelRow, location, deadline, "click", forRestore);
  }
  await first.waitFor({ state: "visible", timeout: pickerTimeout(deadline) });
  // Bind all levels, the owning mode and the account to the same DOM read.
  const observed = usingSnapshots ? await withinDeadline(() => snapshotLevels(menu, deadline), deadline) : await evaluateBeforeDeadline(() => first.evaluate((node, menuId) => {
    const page = node.ownerDocument;
    const resolvedAccountLabel = readDocumentAccount(page);
    const checked = page.querySelectorAll('[role="menuitemradio"][data-mode-id][aria-checked="true"]');
    const row = page.querySelector('.cdk-overlay-pane [value="thinking_level"]');
    const menu = page.getElementById(menuId);
    const levels = menu?.contains(node) ? Array.from(menu.querySelectorAll('[role="menuitemradio"]'), item => ({
      label: (item.querySelector(".label-container > .label")?.textContent ?? "").replace(/\s+/g, " ").trim(),
      selected: item.classList.contains("selected") || item.getAttribute("aria-checked") === "true",
    })) : [];
    const mode = row?.getAttribute("aria-controls") === menuId && checked.length === 1 ? checked[0].getAttribute("data-mode-id") : undefined;
    const bound = page[Symbol.for("gemination.rootRestoration")];
    return { href: page.location.href, label: resolvedAccountLabel, mode, levels, rootToken: bound && !bound.moved ? bound.token : undefined };
  }, menu), deadline);
  const { levels } = observed;
  const labels = new Set(levels.map(level => level.label));
  if (labels.has("") || labels.size !== levels.length || levels.filter(level => level.selected).length !== 1) {
    throw new Error("web_model_mismatch");
  }
  return { items, levels, observed };
}

function readMode(node, includeDocument) {
  const mode = {
    id: node.getAttribute("data-mode-id"),
    label: (node.querySelector(".label-container > .label")?.textContent ?? "").replace(/\s+/g, " ").trim(),
  };
  if (!includeDocument) return mode;
  const page = node.ownerDocument;
  const accountLabel = readDocumentAccount(page);
  // The token of a cleanup tab's bound root document, until it navigates.
  const bound = page[Symbol.for("gemination.rootRestoration")];
  return { ...mode, href: page.location.href, account: accountLabel, rootToken: bound && !bound.moved ? bound.token : undefined };
}

function observeMode(item, withDocument, deadline) {
  if (usingSnapshots) return withinDeadline(() => snapshotMode(item, withDocument, deadline), deadline);
  return evaluateBeforeDeadline(() => item.evaluate(readMode, withDocument), deadline);
}

// Opens the picker, reads the checked mode ID and the listed modes in menu
// order, with the thinking levels of the checked mode when levelsOf(id)
// holds, and closes it again. Levels that cannot be read stay unknown.
async function readPicker(levelsOf = () => false, options = {}) {
  const { deadline } = options;
  try {
    const first = await readPickerOnce(levelsOf, options);
    if (first.picker) return first.picker;

    // The tab handle can lag behind the document. Reopen only in the chat
    // that owned the checked row, without attributing new choices to navigation.
    await verifyDispatchAccount(false, first.location, deadline);
    const second = await readPickerOnce(levelsOf, { deadline, expectedLocation: first.location, forRestore: options.forRestore });
    remainingTime(deadline);
    if (second.picker) return second.picker;
    throw new Error("web_model_mismatch");
  } catch (error) {
    // A locator may time out on its own before the request deadline.
    if (isTimeout(error)) remainingTime(deadline);
    throw error;
  }
}

async function readPickerOnce(levelsOf, { original, deadline, expectedLocation, forRestore }) {
  const checked = await openPicker(deadline, expectedLocation, forRestore);
  const requiredLocation = expectedLocation ?? (original ? savedHref : null);
  const freshRoot = Boolean(continuation && !savedHref && !expectedLocation);
  let location;
  let dismissed;
  let id;
  let levels;
  const listed = [];
  try {
    // Navigation may change the saved preference before the menu finishes loading.
    const selected = await observeMode(checked, true, deadline);
    checkAddress(selected.href, freshRoot, requiredLocation);
    checkBoundDocument(selected, requiredLocation);
    checkLabel(selected.account);
    location = expectedLocation ?? selected.href;
    id = selected.id;
    if (original && id !== original.id && /^[a-f0-9]{16}$/.test(id)) {
      savedPreference = { mode: { original: original.id, selected: id, applied: true } };
    }
    const items = tab.locator(modeItems);
    for (let i = 0, count = await withinDeadline(() => items.count(), deadline); i < count; i++) {
      const mode = await observeMode(items.nth(i), false, deadline);
      // An upsell row opens an upgrade dialog and leaves the checked mode in place.
      if (!mode.id?.startsWith("upsell_")) listed.push(mode);
    }
    if (levelsOf(id)) {
      let observed;
      try {
        ({ levels, observed } = await openLevels(deadline, location, forRestore));
      } catch (error) {
        if (isVerificationFailure(error)) throw error;
        // An unreadable submenu leaves its levels unknown.
      }
      if (observed) {
        checkAddress(observed.href, false, location);
        checkBoundDocument(observed, location);
        checkLabel(observed.label);
        if (observed.mode !== id) throw new Error("web_model_mismatch");
      }
      if (original && original.id === id) {
        const before = selectedLevel(original);
        const selected = selectedLevel({ levels });
        if (before !== selected) {
          if (!before || !selected) throw new Error("web_model_mismatch");
          savedPreference = { level: { mode: id, original: before, selected } };
        }
      }
    }
    const current = await observeMode(checked, true, deadline);
    checkAddress(current.href, false, location);
    checkBoundDocument(current, location);
    checkLabel(current.account);
    if (current.id !== id || !listed.some(mode => mode.id === current.id && mode.label === current.label)) {
      throw new Error("web_model_mismatch");
    }
    if (original || expectedLocation) await verifyDispatchAccount(false, location, deadline);
  } finally {
    const closeDeadline = deadline === undefined ? actionDeadline : Math.min(deadline + pickerDismissalGrace, restorationDeadline);
    if (!googleSorry) dismissed = await closePicker(closeDeadline, expectedLocation, forRestore);
  }
  if (!dismissed) return { location };
  const ids = new Set(listed.map(mode => mode.id));
  if (!ids.has(id) || ids.size !== listed.length || listed.some(mode => !/^[a-f0-9]{16}$/.test(mode.id) || !mode.label)) {
    throw new Error("web_model_mismatch");
  }
  return { location, picker: { id, listed, levels, location } };
}

function selectedLevel(picker) {
  return picker.levels?.find(level => level.selected)?.label;
}

// The listed modes, with the checked mode's thinking levels when they were read.
function described(picker) {
  return picker.listed.map(mode => mode.id === picker.id && picker.levels
    ? { ...mode, thinking: picker.levels.map(level => level.label) }
    : mode);
}

async function clickPickerOption(option, target, { restoring, deadline, location }) {
  const href = tab.url();
  checkAddress(href, !restoring, restoring ? location : savedHref);
  const expectedLocation = location ?? savedHref ?? href;
  const clickDeadline = Date.now() + pickerTimeout(deadline);
  if (!restoring) active();
  // Resolve the exact item, verify its document and capture the displaced
  // preference in the same operation that clicks it. A challenge visible in
  // that document stops the click.
  const expected = { email: request.email, deadline: clickDeadline, location: expectedLocation, target, challenge: challengeSelector,
    mode: restoring?.mode ?? (target.level === undefined ? undefined : wanted.id),
    label: restoring ? undefined : wanted.label, level: restoring?.level?.selected };
  const current = usingSnapshots ? await withinDeadline(() => snapshotPickerOption(target, expected, clickDeadline, Boolean(restoring)), clickDeadline) : await evaluateBeforeDeadline(() => option.evaluate((node, expected) => {
    const page = node.ownerDocument;
    const resolvedAccountLabel = readDocumentAccount(page);
    const state = { href: page.location.href, account: resolvedAccountLabel, clicked: false };
    const view = page.defaultView;
    if (Array.from(page.querySelectorAll(expected.challenge)).some(item => item.isConnected && item.ownerDocument === page &&
        !item.closest('[aria-hidden="true"], [inert]') && view?.getComputedStyle(item).visibility === "visible" &&
        Array.from(item.getClientRects()).some(rect => rect.width > 0 && rect.height > 0))) return { ...state, challenge: true };
    const email = state.account?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1];
    if (email?.toLowerCase() !== expected.email || !node.isConnected || view?.document !== page) return state;
    if (typeof expected.location === "string") {
      if (state.href !== expected.location) return state;
    } else {
      // A restoring click at the chat root needs the document bound there,
      // which no navigation has left since.
      const bound = page[Symbol.for("gemination.rootRestoration")];
      if (state.href !== expected.location.root || !bound || bound.moved || bound.token !== expected.location.token) return state;
    }
    const modes = page.querySelectorAll('[role="menuitemradio"][data-mode-id][aria-checked="true"]');
    const mode = modes.length === 1 ? modes[0].getAttribute("data-mode-id") : undefined;
    if (!/^[a-f0-9]{16}$/.test(mode ?? "") || (expected.mode && mode !== expected.mode)) return state;
    const title = item => item.querySelector(".label-container > .label")?.textContent?.replace(/\s+/g, " ").trim();
    const { target } = expected;
    let original = mode;
    if (target.level !== undefined) {
      if (expected.label && title(modes[0]) !== expected.label) return state;
      const row = page.querySelector('.cdk-overlay-pane [value="thinking_level"]');
      const menu = page.getElementById(row?.getAttribute("aria-controls") ?? "");
      if (node.getAttribute("role") !== "menuitemradio" || !menu?.contains(node)) return state;
      const items = Array.from(menu.querySelectorAll('[role="menuitemradio"]'));
      const selected = items.filter(item => item.classList.contains("selected") || item.getAttribute("aria-checked") === "true");
      const label = item => (item.querySelector(".label-container > .label")?.textContent ?? "").replace(/\s+/g, " ").trim();
      if (selected.length !== 1 || label(node) !== target.level || items.filter(item => label(item) === target.level).length !== 1) return state;
      original = label(selected[0]);
      if (!original || (expected.level && original !== expected.level)) return state;
    } else if (node.getAttribute("data-mode-id") !== target.mode || (expected.label && title(node) !== expected.label)) {
      return state;
    }
    if (Date.now() >= expected.deadline) return { ...state, expired: true };
    const clicked = original !== (target.level ?? target.mode);
    if (clicked) node.click();
    return { ...state, clicked, original };
  }, expected), clickDeadline);
  if (current.challenge) {
    googleSorry = true;
    throw new Error("google_sorry");
  }
  checkAddress(current.href, !restoring, expectedLocation);
  checkLabel(current.account);
  if (current.expired) throw new Error("browser_timeout");
  if (!restoring) {
    if (!current.original) throw new Error("web_model_mismatch");
    if (current.clicked) {
      // Cleanup before a send finds no chat ID, so it binds to this address.
      if (target.level === undefined) restore = { ...restore, location: expectedLocation, mode: { original: current.original, selected: target.mode } };
      else restore = { ...restore, location: expectedLocation, level: { mode: wanted.id, original: current.original, selected: target.level } };
    }
  }
  return current.clicked;
}

// Clicks a listed mode, which also closes the picker.
async function chooseMode(id, { restoring, deadline, location } = {}) {
  const forRestore = Boolean(restoring);
  await openPicker(deadline, location, forRestore);
  const option = tab.locator('[role="menuitemradio"][data-mode-id="' + id + '"]');
  try {
    if (await clickPickerOption(option, { mode: id }, { restoring, deadline, location })) {
      await option.waitFor({ state: "hidden", timeout: pickerTimeout(deadline) });
      return;
    }
  } catch (error) {
    if (restoring && !isVerificationFailure(error)) await closePicker(deadline, location, forRestore);
    throw error;
  }
  await closePicker(deadline, location, forRestore);
}

// Clicks a thinking level of the checked mode and closes the picker when the
// click leaves it open.
async function chooseLevel(label, { restoring, deadline, location } = {}) {
  const forRestore = Boolean(restoring);
  await openPicker(deadline, location, forRestore);
  let clicked;
  try {
    const { items, levels } = await openLevels(deadline, location, forRestore);
    const index = levels.findIndex(level => level.label === label);
    if (index < 0) throw new Error("web_model_mismatch");
    clicked = await clickPickerOption(items.nth(index), { level: label }, { restoring, deadline, location });
  } catch (error) {
    if (!isVerificationFailure(error)) await closePicker(deadline, location, forRestore);
    throw error;
  }
  if (clicked) {
    try {
      // Leave time to close a menu that stays open and restore the mode.
      const timeout = Math.min(restoring ? 500 : 5_000, pickerTimeout(deadline));
      await tab.locator(checkedMode).waitFor({ state: "hidden", timeout });
      return;
    } catch {
      // Some level choices leave the picker open.
    }
  }
  await closePicker(deadline, location, forRestore);
}

function listsMode(picker, wanted) {
  return picker.listed.some(mode => mode.id === wanted.id && mode.label === wanted.label);
}

async function readWebModel(deadline = actionDeadline) {
  try {
    const picker = await readPicker(id => id === wanted.id && wanted.thinking !== undefined, { deadline, expectedLocation: savedHref });
    remainingTime(deadline);
    if (!listsMode(picker, wanted) ||
        (picker.id === wanted.id && wanted.thinking !== undefined && !picker.levels?.some(level => level.label === wanted.thinking))) {
      throw new Error("web_model_mismatch");
    }
    return picker;
  } catch (error) {
    pickerFailure(error, deadline);
  }
}

function pickerFailure(error, deadline) {
  checkGooglePage(tab.url());
  if (isVerificationFailure(error) || error?.picker || error?.message === "browser_timeout" || error?.message === "browser_cancelled") throw error;
  remainingTime(deadline);
  throw new Error("web_model_mismatch");
}

function isWantedModel(picker) {
  return picker.id === wanted.id && (wanted.thinking === undefined || selectedLevel(picker) === wanted.thinking);
}

async function armDispatchPicker(deadline, observedDrift = false) {
  active();
  const picker = await readWebModel(deadline);
  if (stalled && await resumeFirstChat()) return false;
  try {
    if (!isWantedModel(picker)) {
      await applyWebModel(picker, deadline);
    } else if (observedDrift) {
      // Only a change that persists across the two observations is reselected.
      throw new Error("web_model_mismatch");
    }
    // Leave the menu open for the same-document check after the host rereads
    // the cooldown. The earlier read may have retried a dismissed menu.
    const checked = await openPicker(deadline);
    if (wanted.thinking !== undefined) {
      const selected = await observeMode(checked, true, deadline);
      checkAddress(selected.href, true);
      checkLabel(selected.account);
      if (selected.id === wanted.id) await openLevels(deadline);
    }
    remainingTime(deadline);
    readyTab = tab;
  } catch (error) {
    pickerFailure(error, deadline);
  }
  return !(stalled && await resumeFirstChat());
}

// Returns only when the picker shows request.webModel checked under its label,
// at its thinking level when it names one.
async function selectWebModel() {
  const id = wanted?.id ?? request.defaultModeId;
  const picker = await readPicker(checked => canResume || checked === id, { expectedLocation: savedHref });
  canResume &&= picker.levels !== undefined;
  wanted ??= picker.listed.find(mode => mode.id === id);
  if (!wanted || !listsMode(picker, wanted)) throw new Error("web_model_mismatch");
  await applyWebModel(picker, actionDeadline);
}

async function applyWebModel(initial, deadline) {
  const levelsOf = checked => checked === wanted.id;
  let picker = initial;
  const options = { deadline, expectedLocation: savedHref };
  if (modelSelected && !isWantedModel(picker)) {
    if (reselections >= 3) throw new Error("web_model_mismatch");
    reselections++;
  }
  if (picker.id !== wanted.id) {
    if (restore?.mode) delete restore.mode;
    await chooseMode(wanted.id, { deadline });
    picker = await readPicker(levelsOf, options);
    if (picker.id !== wanted.id || !listsMode(picker, wanted)) throw new Error("web_model_mismatch");
    if (restore?.mode) {
      restore.mode.applied = true;
      if (savedPreference?.mode) {
        if (restore.mode.original === savedPreference.mode.selected) restore.mode.original = savedPreference.mode.original;
        savedPreference = undefined;
      }
    }
  }
  if (wanted.thinking !== undefined) {
    if (!picker.levels?.some(level => level.label === wanted.thinking)) throw new Error("web_model_mismatch");
    if (selectedLevel(picker) !== wanted.thinking) {
      if (restore?.level) delete restore.level;
      await chooseLevel(wanted.thinking, { deadline });
      picker = await readPicker(levelsOf, options);
      if (!listsMode(picker, wanted) || !isWantedModel(picker)) {
        throw new Error("web_model_mismatch");
      }
      // Coalesce both changes to this one setting. A user can legitimately
      // choose the intermediate saved-chat level while the request is running.
      if (restore?.level && savedPreference?.level?.mode === wanted.id) {
        if (restore.level.original === savedPreference.level.selected) restore.level.original = savedPreference.level.original;
        savedPreference = undefined;
      }
    }
  }
  canResume &&= picker.levels !== undefined;
  models = described(picker);
  modelSelected = true;
}

// Puts the account's previous thinking level and then its previous mode back
// once. It touches the picker only while it shows this account and the
// request's choice is still in place, and it never replaces the request's own
// outcome.
function putBack() {
  return restoring ??= restorePreferences();
}

async function restorePreferences() {
  // A fresh chat whose Send may have been clicked touches no chat: its choices
  // go back in a cleanup tab at the account's chat root, which is never opened
  // after cancellation or once the host reported a shared cooldown. After
  // Google's refusal no picker is touched at all.
  const atRoot = !continuation && (sentAt !== undefined || sendStarted);
  if (!cancelled) actionDeadline = Math.min(Date.now() + (atRoot ? rootRestorationBudget : restorationBudget), restorationDeadline);
  if (![restore, savedPreference].some(pending => pending?.mode || pending?.level)) return;
  if (googleSorry || snapshotUnsafe || (pageScriptsBlocked && !usingSnapshots) || (atRoot && sharedCooldown)) return;
  // Set once a restoring click was attempted.
  let restored = false;
  try {
    // Preferences belong to the account. Each action binds to the saved chat's
    // exact address for a continuation, before any send to the address where
    // the request changed the picker, and after a fresh chat sent to the
    // cleanup tab's bound root document.
    const options = { expectedLocation: atRoot ? await openRootTab() : savedHref ?? restore?.location, forRestore: true };
    const accountLocation = atRoot ? options.expectedLocation : savedHref;
    for (const pending of [restore, savedPreference]) {
      if (!pending?.mode && !pending?.level) continue;
      await verifyAccount(false, accountLocation);
      let picker = await readPicker(id => pending.level?.mode === id, options);
      if (pending.level && picker.id === pending.level.mode && selectedLevel(picker) === pending.level.selected) {
        restored = true;
        await chooseLevel(pending.level.original, { location: picker.location, restoring: { mode: picker.id, level: pending.level } });
        if (!pending.mode) continue;
        await verifyAccount(!continuation, accountLocation);
        picker = await readPicker(undefined, options);
      }
      if (pending.mode) {
        if (picker.id === pending.mode.selected) {
          if (picker.id !== pending.mode.original) {
            restored = true;
            await chooseMode(pending.mode.original, { location: picker.location, restoring: { mode: picker.id } });
          }
        } else if (pending.mode.applied || picker.id !== pending.mode.original) break;
      }
    }
    // Report the picker as restoration left it, read in the same tab and
    // document with the same address and account checks. The driver passes
    // this frame over; the Aside session output keeps it as the record of the
    // restored choice. level is the selected label, or null when the mode has
    // no level row or its submenu could not be read; levelsRead tells those
    // apart.
    if (restored) {
      const after = await readPicker(() => true, options);
      console.log("GEMINATION_RESTORED/1 " + JSON.stringify({ mode: after.id, level: selectedLevel(after) ?? null, levelsRead: after.levels !== undefined }));
    }
  } catch {
    // The request's outcome stands if the picker or account is no longer available.
  } finally {
    if (heldTab) {
      const cleanupTab = tab;
      tab = heldTab;
      heldTab = undefined;
      // The cleanup tab is read for Google's refusal before it closes.
      if (!googleSorry) await checkForRefusal(cleanupTab, Math.min(restorationDeadline, Date.now() + finalReadBudget)).catch(() => {});
      // A close that never settles cannot hold the request's outcome.
      await closeAll([cleanupTab]);
    }
  }
}

// Opens the cleanup tab at the account's chat root within the restoration
// deadline and binds the document it shows. One read of that document checks
// that it is at the exact chat root address and shows this account and no
// challenge, and stores a token there; any navigation of the document clears
// it, and a reload or another document holds none. The token ties every later
// picker read and click to the document that read checked. Without the
// Navigation API nothing is bound.
async function openRootTab() {
  const timeout = remainingTime();
  const opening = openOwnedTab(chatRoot);
  let timer;
  const opened = await Promise.race([
    opening,
    new Promise(resolve => { timer = setTimeout(resolve, timeout); }),
  ]).finally(() => clearTimeout(timer));
  if (!opened) {
    // A tab that arrives after the deadline gets no picker work and closes
    // when it arrives.
    opening.then(closeQuietly, () => {});
    throw new Error("browser_timeout");
  }
  heldTab = tab;
  tab = opened;
  checkGooglePage(tab.url());
  // The account link shows once Gemini has loaded. This wait only paces the
  // read below, which checks the document it binds.
  const account = firstVisibleAccount(tab);
  await beforeDeadline(timeout => account.waitFor({ state: "visible", timeout: Math.min(12_000, timeout) }));
  if (usingSnapshots) return withinDeadline(() => watchSnapshotRoot(tab, actionDeadline));
  const roots = accountId === 0 ? [chatRoot, "https://gemini.google.com/app"] : [chatRoot];
  const bound = await evaluateBeforeDeadline(() => tab.evaluate(({ email, roots, selector }) => {
    const label = readDocumentAccount(document);
    const challenge = Array.from(document.querySelectorAll(selector)).some(node => node.isConnected && node.ownerDocument === document &&
      !node.closest('[aria-hidden="true"], [inert]') && getComputedStyle(node).visibility === "visible" &&
      Array.from(node.getClientRects()).some(rect => rect.width > 0 && rect.height > 0));
    const state = { href: location.href, label, challenge };
    const key = Symbol.for("gemination.rootRestoration");
    if (challenge || !roots.includes(location.href) || label?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1]?.toLowerCase() !== email ||
        document[key] || typeof navigation === "undefined") return state;
    const binding = { token: crypto.randomUUID(), moved: false };
    navigation.addEventListener("navigate", () => { binding.moved = true; });
    document[key] = binding;
    return { ...state, token: binding.token };
  }, { email: request.email, roots, selector: challengeSelector }, isolatedWorld));
  if (bound.challenge) {
    googleSorry = true;
    throw new Error("google_sorry");
  }
  checkAddress(bound.href, true);
  checkLabel(bound.label);
  if (!roots.includes(bound.href) || !bound.token) throw conversationMismatch("root_not_bound");
  return { root: bound.href, token: bound.token };
}

// Runs inside the tab. History checks and replies use precisely the same
// Markdown renderer.
function inspectTurn(root, spec) {
  // A document-level call passes only its spec. Progress and reply reads and a
  // legacy request's dispatch act on the document. A bound send uses the editor
  // its history check stored, so it never waits for a locator to resolve.
  if (typeof root?.email === "string") {
    spec = root;
    root = spec.action === "send" && !spec.legacy ? document[Symbol.for("gemination.verifiedTurn")]?.editor : undefined;
  }
  // In plain form editors Chromium's insertText splits lines into sibling
  // elements. A form that stores textContent then silently loses every LF.
  // Keep one literal text node, without parsing prompt data as HTML or typing
  // Enter. Let the form cancel the edit and re-check ownership after its events.
  if (spec.action === "prepareInput") {
    if (!root.closest("form")) return false;
    const occupied = () => Boolean((root.value ?? root.textContent ?? "").trim());
    if (occupied()) return "existing_draft";
    if (!spec.prompt || !root.isContentEditable || root.classList.contains("ql-editor")) return false;
    const data = spec.prompt.replace(/\r\n/g, "\n");
    const input = { inputType: "insertText", data, bubbles: true, composed: true };
    function editable() {
      const bound = document[Symbol.for("gemination.verifiedTurn")];
      const address = readDocumentAccount(document)?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1];
      if (address?.toLowerCase() !== spec.email) return "account_mismatch";
      if (Date.now() >= spec.deadline || !root.isConnected || !root.isContentEditable || occupied() ||
          !root.closest("form") || location.href !== spec.href || document.activeElement !== root ||
          (!spec.legacy && (bound?.editor !== root || bound.sent || bound.href !== spec.href))) return "composer_changed";
    }
    root.focus();
    const problem = editable();
    if (problem) return problem;
    if (!root.dispatchEvent(new InputEvent("beforeinput", { ...input, cancelable: true }))) return "composer_changed";
    const changed = editable();
    if (changed) return changed;
    const text = document.createTextNode(data);
    root.replaceChildren(text);
    document.getSelection()?.collapse(text, data.length);
    root.dispatchEvent(new InputEvent("input", input));
    return "inserted";
  }
  if (spec.action === "entered") {
    if (!draftMatches(root)) return false;
    if (spec.legacy && root.closest("form")) {
      document[Symbol.for("gemination.verifiedTurn")] = { editor: root, href: location.href, sent: false };
    }
    return true;
  }
  // Recover fenced code as well as prose. Gemini renders fences as HTML and
  // drops their labels. The gateway runs only a column-0 fence carrying the
  // request nonce, so quoted and listed content keeps its markdown prefix.
  // A list item continues at four spaces, so no fence inside it can open
  // or close a top-level fence. Only a rendered code block may write a
  // fence line: its lines carry a private marker while rendering, and any
  // other line that would open or close a fence, such as backticks or
  // tildes written in a paragraph, is escaped with a backslash.
  const own = String.fromCharCode(1);
  function prefixLines(text, first, rest) {
    return text.split("\n").map((line, index) => (index ? rest : first) + line).join("\n");
  }
  function render(node) {
    if (node.nodeType === Node.TEXT_NODE) return (node.textContent || "").replaceAll(own, "");
    // Gemini inserts follow-up suggestions inside the answer Markdown after
    // completion and removes them on the next send. They are UI, not model text.
    if (!(node instanceof Element) || node.matches('button,script,style,[aria-hidden="true"],elicitations,[data-testid="chat-response-action-bar"]')) return "";
    if (node.matches("code-block,pre")) {
      const pre = node.matches("pre") ? node : node.querySelector("pre");
      if (pre) {
        const code = pre.querySelector("code") || pre;
        const content = (code.textContent || "").replaceAll(own, "");
        const tag = [code, pre, node].flatMap(el => [el.getAttribute("data-language"),
          ...Array.from(el.classList).filter(c => c.startsWith("language-")).map(c => c.slice(9))])
          .find(value => value && /^[\w+#.-]{1,40}$/.test(value));
        const fenceLength = Array.from(content.matchAll(/\x60+/g)).reduce((size, run) => Math.max(size, run[0].length + 1), 3);
        const fence = String.fromCharCode(96).repeat(fenceLength);
        return "\n\n" + prefixLines(fence + (tag || "") + "\n" + content.trimEnd() + "\n" + fence, own, own) + "\n\n";
      }
    }
    const children = Array.from(node.childNodes, render).join("");
    if (node.matches("br")) return "\n";
    if (node.matches("li")) return "\n" + prefixLines(children.trim(), "- ", "    ");
    if (node.matches("blockquote")) return "\n\n" + prefixLines(children.trim(), "> ", "> ") + "\n\n";
    if (node.matches("td,th")) return children.trim() + "\t";
    if (node.matches("code")) return String.fromCharCode(96) + children + String.fromCharCode(96);
    if (node.matches("a[href]")) return "[" + children + "](" + node.getAttribute("href").replaceAll(own, "") + ")";
    if (node.matches("p,div,section,tr,ul,ol,h1,h2,h3,h4,h5,h6")) return "\n\n" + children.trim() + "\n\n";
    return children;
  }

  function renderBlock(root) {
    return Array.from(root.childNodes, render).join("").trim().split("\n")
      .map(line => line.startsWith(own) ? line : line.replace(/^( {0,3})(\x60{3}|~{3})/, "$1\\$2"))
      .join("\n").replaceAll(own, "");
  }
  // The text a user turn displays, laid out as innerText would: block-level
  // elements, `br` and Gemini's one-element-per-line rendering break lines.
  // Screen-reader labels (clipped to one pixel or classed for screen readers),
  // control icons and text that is not displayed or not visible do not count.
  // Gemini marks the displayed line elements aria-hidden while it carries the
  // question in a screen-reader label beside them, so that attribute alone
  // cannot hide a rendered line.
  const hiddenParts = 'button,script,style,mat-icon,.cdk-visually-hidden,[class*="screen-reader"]';
  function shownText(node, shown = true) {
    if (node.nodeType === Node.TEXT_NODE) return shown ? node.textContent || "" : "";
    if (node.nodeType !== 1 || node.matches(hiddenParts)) return "";
    if (node.matches('[aria-hidden="true"]') && !node.matches(".query-text-line")) return "";
    const style = getComputedStyle(node);
    if (style.display === "none") return "";
    const boxes = Array.from(node.getClientRects());
    if (boxes.length && boxes.every(box => box.width <= 1 && box.height <= 1)) return "";
    if (node.matches("br")) return "\n";
    const text = Array.from(node.childNodes, child => shownText(child, style.visibility === "visible")).join("");
    return /^(?:inline|contents)/.test(style.display) && !node.matches(".query-text-line") ? text : "\n" + text + "\n";
  }

  // Each flat paragraph in the composer is one draft line. Chromium adds
  // paragraph spacing to the whole editor's innerText. A lone br fills an
  // empty line, including an intentional trailing blank line.
  function draftText(editor) {
    const quill = editor.classList.contains("ql-editor");
    if (!quill && (!editor.isContentEditable || !editor.childElementCount)) return editor.value ?? editor.innerText;
    const lines = [];
    for (const node of editor.childNodes) {
      if (!quill && !lines.length && node.nodeType === Node.TEXT_NODE) {
        lines.push(node.textContent);
        continue;
      }
      if (!/^(?:P|DIV|BLOCKQUOTE|H[1-6])$/.test(node.nodeName) || node.querySelector("p, div, blockquote")) {
        // Quill's logical line breaks cannot be recovered from layout spacing.
        return quill ? undefined : editor.innerText;
      }
      if (node.childNodes.length === 1 && node.childNodes[0].nodeName === "BR") {
        lines.push("");
      } else if (quill) {
        // Inline text formatting preserves the line. Embeds and other structures
        // need their own interpretation before they can prove a plain-text draft.
        if (node.querySelector(':not(a,b,code,em,i,s,span,strong,sub,sup,u), .ql-cursor, [contenteditable="false"]')) return undefined;
        lines.push(node.textContent);
      } else {
        lines.push(node.innerText);
      }
    }
    return lines.join("\n");
  }

  function draftMatches(editor) {
    return draftText(editor)?.replace(/\r\n/g, "\n") === spec.prompt.replace(/\r\n/g, "\n");
  }

  const resolvedAccount = readDocumentAccount(document);
  const identity = { href: location.href, label: resolvedAccount };
  const visible = node => node.isConnected && node.ownerDocument === document &&
    !node.closest('[aria-hidden="true"], [inert]') && getComputedStyle(node).visibility === "visible" &&
    Array.from(node.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  const words = text => text.replace(/\s+/g, " ").trim();
  // A challenge in a document that sends, in a chat that has not answered, or
  // in the chat whose reply is read stops every send, including a replacement.
  if ((spec.action === "send" || spec.action === "ready" || spec.action === "progress" || spec.action === "reply") &&
      Array.from(document.querySelectorAll(spec.challengeSelector)).some(visible)) {
    return { ...identity, challenge: true };
  }
  const email = identity.label?.match(/\(([^()\s]+@[^()\s]+)\)\s*$/)?.[1];
  if (email?.toLowerCase() !== spec.email) return { ...identity, error: "account_mismatch" };
  const binding = Symbol.for("gemination.verifiedTurn");
  const bound = document[binding];
  // An unmounted bound editor returns the send to the host, which rechecks the
  // composer and the shared cooldown before another send.
  if (spec.action === "send" && !spec.legacy && root?.isConnected === false) return { ...identity, waitingForSend: true };
  const editorAction = spec.action !== "progress" && spec.action !== "reply";
  if (!spec.legacy && ((editorAction && (root?.ownerDocument !== document || !root.isConnected)) || document.defaultView?.document !== document)) {
    return { ...identity, error: "conversation_mismatch", check: "editor_document" };
  }
  if (spec.href && identity.href !== spec.href) return { ...identity, error: "conversation_mismatch", check: "address_changed" };
  const responses = document.querySelectorAll(spec.responseSelector);
  const turns = responses.length;
  // Gemini adds the user turn it sends, then its response. The first user turn
  // that was not in this document before Send is this request's turn only if
  // it exists before the document first starts a navigation to a different
  // chat path. A fresh chat's ID may arrive in the same task as the turn, as
  // long as the turn mounts first; a foreign chat opened in the tab navigates
  // before its turns mount. The path that navigation commits to is the chat
  // of this turn, and a document that later leaves it no longer shows the
  // request's chat. A response belongs to this request only if it directly
  // follows that element, the element displays exactly this prompt, and no
  // later user turn exists. Without that evidence the reply is unproven.
  if (bound?.sent) {
    // A document that fails these checks never again proves its chat for the
    // request, so neither a later read nor cleanup can treat it as the
    // request's chat. Each later read names the first failed comparison.
    const mismatch = check => {
      bound.mismatched ||= check;
      return { ...identity, error: "conversation_mismatch", check: bound.mismatched };
    };
    if (bound.mismatched) return mismatch(bound.mismatched);
    if (bound.movedAway) return mismatch("chat_moved_away");
    if (bound.chatPath && location.pathname !== bound.chatPath) return mismatch("chat_path_changed");
    // Gemini renders a fresh chat's conversation again as it assigns the
    // chat's ID. Each turn's container holds its question and response, so a
    // reply read between the two renderings finds this turn's response
    // missing and reads again.
    const whole = spec.turns + 1;
    if (spec.action === "reply" && turns < whole) return { ...identity, settling: true };
    const response = responses[spec.turns];
    if (response) {
      const order = Array.from(document.querySelectorAll(spec.querySelector + ", " + spec.responseSelector));
      const at = order.indexOf(response);
      const query = order[at - 1];
      if (!bound.query) return mismatch("turn_not_recorded");
      if (bound.chatChanged) return mismatch("chat_changed");
      if (query !== bound.query) {
        // Equal text is not identity, except for this turn rendered again in
        // its own chat: the element Send mounted left the document, the one
        // before the response is new since Send, the chat path is the one the
        // first navigation after Send fixed, the chat holds exactly this many
        // turns, and when a tool nonce was issued the prompt still holds it.
        // The displayed prompt and the absence of a later question are checked
        // below, as for the element Send mounted.
        const invalidNonce = spec.nonce !== undefined &&
          (typeof spec.nonce !== "string" || !/^gm-[a-f0-9]{32}$/.test(spec.nonce) || !spec.prompt.includes(spec.nonce));
        if (invalidNonce || bound.query.isConnected || !query?.matches(spec.querySelector) || !bound.earlier || bound.earlier.has(query) ||
            !bound.chatPath || turns !== whole || document.querySelectorAll(spec.querySelector).length !== whole) {
          return mismatch("turn_replaced");
        }
        bound.query = query;
      }
      if (response.matches('section[data-test-id="model-response"]') || query.matches('section[data-test-id="user-query"]')) {
        if (!query.matches('section[data-test-id="user-query"]') || !response.matches('section[data-test-id="model-response"]') ||
            response.previousElementSibling !== query) {
          return mismatch("turn_pair");
        }
        // Completion may have been invalidated between the locator wait and this read.
        if (spec.action === "reply" && response.getAttribute("data-turn-status") !== "settled") return { ...identity, settling: true };
      }
      if (words(shownText(query)) !== words(spec.prompt)) return mismatch("turn_text_differs");
      if (order.slice(at + 1).some(node => node.matches(spec.querySelector))) return mismatch("later_turn");
    }
  }
  if (spec.action === "progress") {
    // A new chat can start rendering before the response host or URL appears.
    // Ignore app-wide spinners and the Stop button, which can appear on a lost send.
    const generating = bound?.query?.matches('section[data-test-id="user-query"]') || Array.from(document.querySelectorAll(
      spec.querySelector + ', message-content, model-thoughts, .thoughts-content, .thinking-content',
    )).some(node => visible(node) && !node.closest('nav, aside, [role="navigation"], rich-textarea, [role="textbox"]') &&
      words(node.textContent ?? "").length > 0) ||
      Array.from(document.querySelectorAll('[aria-busy="true"], [role="progressbar"]')).some(node =>
        visible(node) && node.closest(".conversation-container, response-container, .response-container, message-content, model-thoughts"));
    return { ...identity, turns, sent: bound?.sent === true, generating };
  }
  if (spec.action === "historyState") {
    const loading = document.readyState !== "complete" ||
      Array.from(document.querySelectorAll('[aria-busy="true"], [role="progressbar"]')).some(node =>
        !node.closest('[aria-hidden="true"], [inert]') && getComputedStyle(node).visibility === "visible" &&
        Array.from(node.getClientRects()).some(rect => rect.width > 0 && rect.height > 0));
    return { ...identity, turns, loading };
  }
  if (spec.legacy && turns && spec.action !== "reply") return { ...identity, error: "expected_new_chat" };
  if (turns !== spec.turns + Number(spec.action === "reply")) return { ...identity, error: "conversation_mismatch", check: "turn_count" };
  function read(response) {
    if (response.matches('section[data-test-id="model-response"]')) {
      const bodies = response.querySelectorAll(spec.sectionBody);
      if (response.getAttribute("data-turn-status") !== "settled" || bodies.length !== 1) return "";
      const body = bodies[0];
      if (!visible(body) || body.querySelector("input, textarea, select, iframe, [contenteditable]")) return "";
      // Only neutral layout wrappers may intervene. Never lift a quoted block,
      // a response action or a nested turn to a top-level answer.
      for (let node = body; node !== response; node = node.parentElement) {
        if (node !== body && !node.matches("div")) return "";
        if (node.matches('[data-testid="chat-response-action-bar"], [hidden], [aria-hidden="true"], [inert], [contenteditable], [role="button"], [role="toolbar"]')) return "";
      }
      return renderBlock(body);
    }
    return Array.from(response.querySelectorAll("message-content .markdown"), renderBlock).filter(Boolean).join("\n\n");
  }
  const previous = spec.turns ? read(responses[spec.turns - 1]) : undefined;
  // This tab belongs to one request. Keep the authenticated text and editor in
  // their own document so navigation or locator re-resolution loses the binding.
  if (spec.action === "history") {
    if (!spec.turns) {
      document[binding] = { editor: root, href: identity.href, sent: false };
      return identity;
    }
    if (!previous) return { ...identity, error: "conversation_mismatch", check: "history_missing" };
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(previous)).then(buffer => {
      const hash = Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join("");
      if (hash !== spec.replyHash) return { ...identity, error: "conversation_mismatch", check: "history_changed" };
      document[binding] = { editor: root, href: identity.href, previous, sent: false };
      return identity;
    });
  }
  // A reply, including a fresh chat's first one, needs the document that sent it.
  if (spec.turns || spec.action === "reply") {
    if (!bound) return { ...identity, error: "conversation_mismatch", check: "binding_missing" };
    if (previous !== bound.previous) return { ...identity, error: "conversation_mismatch", check: "previous_changed" };
    if (bound.sent !== (spec.action === "reply")) return { ...identity, error: "conversation_mismatch", check: "send_state" };
  }
  if (spec.action === "send" || spec.action === "ready") {
    if (!spec.legacy && (!bound || bound.sent || bound.href !== identity.href || bound.editor !== root || !visible(root) || !draftMatches(root))) {
      return { ...identity, error: "conversation_mismatch", check: "composer_changed" };
    }
    const buttons = Array.from(document.querySelectorAll(spec.sendButton)).filter(visible);
    if (buttons.length === 1 && buttons[0].closest("form") && buttons[0].getAttribute("data-test-id") === "send-button") {
      const editor = bound?.editor;
      const form = editor?.closest("form");
      if (!form || buttons[0].form !== form || !form.contains(buttons[0]) || bound.sent ||
          !visible(editor) || !draftMatches(editor)) return { ...identity, error: "conversation_mismatch", check: "composer_owner" };
    }
    if (!spec.legacy && buttons.length === 1) {
      const composerOf = node => node.closest("input-area-v2") ?? node.form ?? node.closest("form");
      const button = buttons[0];
      const owner = composerOf(root);
      if (owner !== composerOf(button)) return { ...identity, error: "conversation_mismatch", check: "composer_owner" };
      if (!owner) {
        // Without a declared owner, verify the editor container has one textbox
        // and contains the same Send control that was present at readiness.
        const host = root.closest("rich-textarea") ?? root.closest(".ql-container") ?? root;
        const container = host.parentElement;
        const editors = container?.querySelectorAll(
          '.ql-editor, [role="textbox"], [contenteditable="true"], [contenteditable="plaintext-only"], textarea, ' +
          'input:not([type]), input:is([type="text"], [type="search"], [type="email"], [type="url"], [type="tel"])',
        );
        if (!container?.contains(button) || editors.length !== 1 || editors[0] !== root ||
            (spec.action === "send" && bound.readyButton !== button)) return { ...identity, error: "conversation_mismatch", check: "composer_container" };
        if (spec.action === "ready") bound.readyButton = button;
      }
    }
    if (Date.now() >= spec.deadline) return { ...identity, error: "browser_timeout" };
    const model = spec.model;
    if (model && buttons.length === 1) {
      const checked = document.querySelectorAll('[role="menuitemradio"][data-mode-id][aria-checked="true"]');
      const mode = checked.length === 1 && visible(checked[0]) ? checked[0] : undefined;
      // A dismissed menu is checked again before the next cooldown read.
      if (!mode) return { ...identity, pickerClosed: true };
      const id = mode.getAttribute("data-mode-id");
      const label = mode.querySelector(".label-container > .label")?.textContent?.replace(/\s+/g, " ").trim();
      if (!id || !label || id === model.id && label !== model.label) return { ...identity, error: "web_model_mismatch" };
      if (id !== model.id) return { ...identity, pickerDrift: true };
      if (model.thinking !== undefined) {
        const row = document.querySelector('.cdk-overlay-pane [value="thinking_level"]');
        const menu = document.getElementById(row?.getAttribute("aria-controls") ?? "");
        const levels = Array.from(menu?.querySelectorAll('[role="menuitemradio"]') ?? []).filter(visible);
        if (!levels.length) return { ...identity, pickerClosed: true };
        const selected = levels.filter(item => item.classList.contains("selected") || item.getAttribute("aria-checked") === "true");
        const labelOf = item => item?.querySelector(".label-container > .label")?.textContent?.replace(/\s+/g, " ").trim();
        if (selected.length !== 1 || !labelOf(selected[0]) || levels.filter(item => labelOf(item) === model.thinking).length !== 1) {
          return { ...identity, error: "web_model_mismatch" };
        }
        if (labelOf(selected[0]) !== model.thinking) return { ...identity, pickerDrift: true };
      }
    }
    // No await or live locator between this document's checks and its UI action.
    if (Date.now() >= spec.deadline) return { ...identity, error: "browser_timeout" };
    if (buttons.length !== 1) return { ...identity, waitingForSend: true };
    if (spec.action === "ready") return identity;
    // A legacy document is bound when it sends. The Navigation API's navigate
    // event fires synchronously before a same-document navigation commits,
    // including history.pushState and replaceState, so the first navigation to
    // another path decides whether this request's turn already exists, before
    // the page's own currententrychange handlers can render another chat. A
    // same-path navigation (query or fragment) does not count. Until a turn is
    // recorded, the observer records the first new user turn when no such
    // navigation came first. Without the Navigation API nothing is recorded,
    // which fails closed. That first navigation is taken as Gemini assigning
    // the new chat's ID unless it is one an ID assignment never produces: a
    // history traversal, or a chat this document already linked to at Send,
    // since a new chat's ID cannot be linked before it exists. Residuals: a
    // navigate listener the page registered earlier could synchronously mount
    // another chat's turn in the same dispatch, before this listener runs; and
    // a chat not linked at Send, opened by an in-app push or replace before
    // the ID arrives, passes only if Gemini reuses this request's turn
    // elements for it, or if its only turn displays this request's nonce,
    // which no chat but this request's own holds.
    const sent = bound ?? {};
    const navigation = globalThis.navigation;
    let observer;
    let navigated;
    const stop = () => {
      observer?.disconnect();
      navigation?.removeEventListener("navigate", navigated);
    };
    if (navigation) {
      const path = location.pathname;
      const earlier = new Set(document.querySelectorAll(spec.querySelector));
      sent.earlier = earlier;
      const isNew = node => node && !earlier.has(node);
      // A link and a navigation name the same chat when their paths do after
      // percent-decoding, with or without a trailing slash. A malformed escape
      // names no chat.
      const chatId = pathname => {
        try {
          return decodeURIComponent(pathname).match(/^(?:\/u\/\d+)?\/app\/([A-Za-z0-9_-]{1,128})\/?$/)?.[1];
        } catch {
          return undefined;
        }
      };
      const linked = new Set();
      for (const anchor of document.querySelectorAll("a[href]")) {
        let id;
        try {
          // An anchor resolves against its document's base URL, which a
          // <base href> can change.
          id = chatId(new URL(anchor.getAttribute("href"), anchor.baseURI).pathname);
        } catch {
          // A link that is not a URL names no chat.
        }
        if (id) linked.add(id);
      }
      navigated = event => {
        const destination = new URL(event.destination.url).pathname;
        if (sent.chatPath) {
          if (destination === sent.chatPath) return;
          sent.movedAway = true;
          stop();
          return;
        }
        if (destination === path) return;
        if (event.navigationType === "traverse" || linked.has(chatId(destination))) {
          sent.chatChanged = true;
          stop();
          return;
        }
        if (!sent.query) {
          sent.query = Array.from(document.querySelectorAll(spec.querySelector)).find(isNew);
          observer.disconnect();
          if (!sent.query) {
            sent.chatChanged = true;
            stop();
            return;
          }
        }
        sent.chatPath = destination;
      };
      observer = new MutationObserver(records => {
        if (sent.query || sent.chatChanged) return;
        for (const { addedNodes } of records) {
          for (const node of addedNodes) {
            if (node.nodeType !== 1) continue;
            const query = node.matches(spec.querySelector) ? node : node.querySelectorAll(spec.querySelector)[0];
            if (!isNew(query)) continue;
            sent.query = query;
            observer.disconnect();
            return;
          }
        }
      });
      observer.observe(document, { childList: true, subtree: true });
      navigation.addEventListener("navigate", navigated);
    }
    // A replacement sends only while the host's cooldown read is still fresh,
    // and no chat sends after its Send deadline, which keeps a replacement's
    // reply margin. Both checks follow all setup and immediately precede the
    // click, in the same synchronous run; a failed check undoes the setup and
    // binds nothing.
    if (!(Date.now() < spec.deadline)) {
      stop();
      return { ...identity, error: "browser_timeout" };
    }
    if (spec.freshUntil !== undefined && !(Date.now() < spec.freshUntil)) {
      stop();
      return { ...identity, stale: true };
    }
    // A continuation's chat already has its path; a fresh chat's is the first
    // other path it navigates to.
    if (navigation && spec.turns) sent.chatPath = location.pathname;
    sent.sent = true;
    document[binding] = sent;
    buttons[0].click();
    return { ...identity, clicked: true };
  }
  const response = responses[spec.turns];
  const text = read(response);
  // Gemini can mark a section settled before it has painted the answer.
  // Re-read only this already dispatched turn within the existing settle budget.
  if (!text && response.matches('section[data-test-id="model-response"]')) return { ...identity, settling: true, waitingForText: true };
  return { ...identity, turns, text };
}

// freshUntil limits a replacement's send to the time its cooldown read stays fresh.
async function inspectChat(action, deadline = replyDeadline, chat = tab, freshUntil = undefined) {
  const dispatch = action === "ready" || action === "send";
  const legacy = !usingSnapshots && !bindEditor && (dispatch || action === "progress" || action === "reply");
  const freshReply = !continuation && (action === "progress" || action === "reply");
  const reportedHref = chat.url();
  if (freshReply) observeReplyAddress(chat, reportedHref, false);
  else if (dispatch) checkAddress(reportedHref, true);
  const spec = {
    action, legacy, href: freshReply ? undefined : savedHref ?? reportedHref, email: request.email, turns: continuation?.turns ?? 0,
    replyHash: continuation?.replyHash, prompt: request.prompt, nonce: request.turnNonce, deadline, challengeSelector, freshUntil,
    model: action === "send" ? wanted : undefined,
    querySelector, responseSelector, sectionBody, sendButton,
  };
  if (legacy && dispatch) spec.sendButton += ', button.send-button:enabled:not([aria-disabled="true"])';
  if (snapshotTurn) {
    if (action === "send") sendStarted = true;
    try {
      const result = await withinDeadline(() => snapshotTurn.inspect(chat, spec), deadline);
      if (action === "send") sendStarted = result.clicked === true;
      return result;
    } catch (error) {
      if (isVerificationFailure(error) || error?.message === "web_model_mismatch" || cancelled) throw error;
      throw new Error("aside_scripts_blocked");
    }
  }
  const result = await beforeDeadline(() => evaluateBeforeDeadline(() => {
    // A send acts on its document at once, and progress and replies read the
    // document. Only the editor's history checks wait for it to resolve.
    if (action === "send") sendStarted = true;
    if (legacy || action === "send" || action === "progress" || action === "reply") return chat.evaluate(inspectTurn, spec, isolatedWorld);
    return chat.getByRole("textbox", { name: /Gemini/i }).evaluate(inspectTurn, spec);
  }, deadline), deadline, chat);
  if (action === "send") sendStarted = result.clicked === true;
  if (result.challenge) {
    googleSorry = true;
    throw new Error("google_sorry");
  }
  checkAddress(result.href, action === "history" || dispatch);
  checkLabel(result.label);
  if (result.error && action !== "send") throw result.error === "conversation_mismatch" ? pageMismatch(result, action) : new Error(result.error);
  if (freshReply) observeReplyAddress(chat, result.href, true);
  if (action !== "send") remainingTime(deadline);
  return result;
}

async function verifySavedHistory() {
  const previous = tab.locator(responseSelector).nth(continuation.turns - 1).locator(replyComplete);
  for (;;) {
    try {
      await previous.waitFor({ state: "attached", timeout: Math.min(12_000, remainingTime()) });
      break;
    } catch (error) {
      if (!isTimeout(error)) throw error;
      checkGooglePage(tab.url());
      const state = await inspectChat("historyState");
      if (state.turns > continuation.turns || (!state.loading && state.turns < continuation.turns)) {
        throw conversationMismatch("history_turns");
      }
      if (!state.loading) throw new Error("browser_timeout");
    }
  }
  await inspectChat("history");
}

// Loading a saved conversation can change the account's default even without a
// model override. Observe both sides before checking history or filling the editor.
async function openSavedChat() {
  const original = await readPicker(() => true);
  if (!original.levels) throw new Error("web_model_mismatch");
  const root = new URL(await verifyDispatchAccount());
  savedHref = root.origin + root.pathname + "/" + continuation.id;
  if (request.continuationTabReuse === true && typeof tab.navigate === "function") {
    tab = await navigateOwnedTab(tab, savedHref);
  } else {
    // Drivers that have not opted into owned continuation navigation keep
    // their existing open/close path.
    await closeOwned(tab);
    active();
    tab = await openOwnedTab(savedHref);
  }
  navigations++;
  // A navigation that finishes after cancellation began is read for Google's
  // refusal as soon as this operation stops.
  active();
  await verifyAccount(false, savedHref, actionDeadline, true);
  const opened = await readPicker(() => true, { original });
  canResume &&= opened.levels !== undefined;
}

// The request's still-open tabs.
function ownedTabs() {
  return [...new Set([tab, heldTab, stalled?.tab, ...raced])].filter(chat => chat && !closedTabs.has(chat));
}

// Tab openings and navigations still in flight. Cancellation waits for them
// within its window, so a newly opened document is still read for Google's
// refusal. No operation starts once cancellation began, since cancel may
// already have taken its inventory of tabs.
const openings = new Set();
const pendingNavigations = new Set();

async function openOwnedTab(url) {
  active();
  const opening = openTab(url);
  openings.add(opening);
  try {
    const chat = await opening;
    // Gemini hides both account controls once a narrow tab leaves the chat
    // root. Size only our own Aside tabs like the dedicated browser drivers.
    if (chat.setViewportSize) {
      try {
        await withinDeadline(() => chat.setViewportSize({ width: 1280, height: 900 }));
      } catch (error) {
        try {
          await checkForRefusal(chat, Math.min(restorationDeadline, Date.now() + finalReadBudget));
        } finally {
          await closeAll([chat]);
        }
        throw error;
      }
    }
    return chat;
  } finally {
    openings.delete(opening);
  }
}

async function navigateOwnedTab(chat, url) {
  active();
  pendingNavigations.add(chat);
  const navigation = Promise.resolve().then(async () => {
    await chat.navigate(url);
    return chat;
  });
  openings.add(navigation);
  try {
    return await navigation;
  } finally {
    openings.delete(navigation);
    pendingNavigations.delete(chat);
  }
}

// The tabs whose pending openings settle before until.
async function settledOpenings(until) {
  if (!openings.size) return [];
  const arrived = [];
  let timer;
  const settled = Promise.allSettled([...openings]).then(results => {
    for (const result of results) if (result.status === "fulfilled" && result.value) arrived.push(result.value);
  });
  await Promise.race([settled, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, until - Date.now())); })]);
  clearTimeout(timer);
  return [...arrived];
}

async function cancelAndClose() {
  // Every still-open tab the request owns is read first. A challenge the
  // client never saw, for example one shown while the host waited for Send or
  // while a picker operation was still pending, still starts the network
  // cooldown: the host reports a latched refusal after cancel. The read only
  // inspects the document, so it can run beside a pending picker evaluation,
  // and it uses cancel's own window, which a late cancellation still has after
  // the request's restoration deadline. Restoration is bounded by the same
  // absolute window, so this read never makes it run later.
  const refusalChecks = tabs => {
    const deadline = Math.min(actionDeadline, Date.now() + finalReadBudget);
    return Promise.all(tabs.map(chat => checkForRefusal(chat, deadline).catch(() => {})));
  };
  // Keep a handle to tabs whose document may change after the first refusal
  // read, even if their navigation settles before settledOpenings snapshots.
  const inFlightNavigations = [...pendingNavigations];
  const checked = ownedTabs();
  await refusalChecks(checked);
  // A pending tab opening or navigation is awaited while a read still fits
  // in the window. One that settles later is left to its operation, which
  // stops at active() and checks and closes it in failSubmit, and to Aside,
  // which closes the session's tabs when the driver disconnects.
  const arrived = await settledOpenings(actionDeadline - finalReadBudget);
  // A navigation can finish in a tab already read above, so inspect its new
  // document again to catch a refusal that appeared during cancellation.
  const changedDocuments = [...new Set([...arrived, ...inFlightNavigations])];
  if (!googleSorry) await refusalChecks(changedDocuments.filter(chat => !closedTabs.has(chat)));
  try {
    await changingPreference;
  } catch {
    // A failed picker change can still require restoration.
  }
  // A tab the pending operation opened meanwhile gets the same check.
  const chats = [...new Set([...ownedTabs(), ...arrived])].filter(chat => !closedTabs.has(chat));
  if (!googleSorry) await refusalChecks(chats.filter(chat => !checked.includes(chat) && !arrived.includes(chat)));
  tab = stalled?.tab ?? tab;
  await putBack();
  await Promise.allSettled(chats.map(closeOwned));
}

// Once the original's progress is known, the replacement's document check may
// use accountDeadline instead of the read's own bound.
async function resumeFirstChat(deadline = replyDeadline, accountDeadline = deadline) {
  if (sentAt === undefined || !(await chatStarted(stalled?.tab ?? tab, deadline))) return false;
  if (!stalled) return true;
  // The replacement's document is read, with any challenge it shows, before it closes.
  checkAddress(tab.url(), true);
  await verifyDispatchAccount(true, savedHref, accountDeadline);
  active();
  const replacement = tab;
  ({ tab, models, canResume } = stalled);
  stalled = undefined;
  await closeAll([replacement]);
  return true;
}

// After the replacement has sent, one bounded read decides whether the original
// may still supply the reply. It stays eligible only if that read returns from
// the document that sent this request's prompt, still showing its account,
// chat and turn; a reloaded document has lost that binding. A timeout, a
// mismatch or any other failed read leaves only the replacement; a visible
// challenge stops the request.
async function originalEligible(original) {
  try {
    // While the replacement remains a candidate, this read gets at most half
    // the time left, so the replacement keeps at least as much to verify.
    const state = await inspectChat("progress", Date.now() + Math.min(finalReadBudget, (replyDeadline - Date.now()) / 2), original.tab);
    return state.sent === true;
  } catch {
    if (googleSorry) throw new Error("google_sorry");
    if (pageScriptsBlocked) throw new Error("aside_scripts_blocked");
    return false;
  }
}

// Waits within the reply deadline for the first of these chats whose response
// is marked complete. The first chat, the original, wins a tie: it is read
// whenever its response is marked complete once a wait resolves. When every
// wait fails and one of them ran out, the request keeps its timeout
// classification.
async function firstCompleted(chats) {
  const completed = chat => chat.tab.locator(replyComplete);
  let first;
  try {
    first = await beforeDeadline(timeout => Promise.any(chats.map(async chat => {
      await completed(chat).waitFor({ state: "attached", timeout });
      return chat;
    })));
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error;
    for (const chat of chats) checkGooglePage(chat.tab.url());
    throw error.errors.some(isTimeout) ? new Error("browser_timeout") : error.errors[0];
  }
  if (first === chats[0]) return first;
  // A completion read that fails or does not arrive within its own short
  // budget, never more than half the time left before the reply deadline,
  // leaves the chat that completed with at least as much time to verify.
  const tie = await evaluateBeforeDeadline(async () => await completed(chats[0]).count() > 0,
    Date.now() + Math.min(finalReadBudget, (replyDeadline - Date.now()) / 2)).catch(() => false);
  return tie ? chats[0] : first;
}

// Reads the reply once its response is marked complete and Gemini has
// stopped generating, with the address, account and user turn of one document.
// While another candidate remains, the whole read of the chosen chat has one
// short deadline, so it cannot spend the other's time to verify. A read that
// finds the response missing, while Gemini renders the chat again, waits for it
// within that deadline and settleBudget and reads again; nothing is sent again.
async function readReply(deadline) {
  const limit = deadline ?? actionDeadline;
  const index = continuation?.turns ?? 0;
  let settleBy;
  for (;;) {
    const until = settleBy === undefined ? limit : Math.min(limit, settleBy);
    try {
      if (settleBy !== undefined) {
        await beforeDeadline(timeout => tab.locator(responseSelector).nth(index).waitFor({ state: "attached", timeout }), until);
      }
      await beforeDeadline(timeout => completedReply().waitFor({ state: "attached", timeout }), until);
      const stop = tab.getByRole("button", { name: stopButton });
      await beforeDeadline(timeout => stop.waitFor({ state: "hidden", timeout }), until);
    } catch (error) {
      if (settleBy !== undefined && error?.message === "browser_timeout" && Date.now() < limit) throw conversationMismatch("turn_not_settled");
      throw error;
    }
    if (!continuation) observeReplyAddress(tab, tab.url(), false);
    await verifyAccount(false, savedHref, limit);
    active();
    const result = await inspectChat("reply", deadline ?? replyDeadline);
    if (!result.settling) {
      if (!result.text) throw new Error("empty_response");
      return result;
    }
    settleBy ??= Date.now() + settleBudget;
    if (result.waitingForText) await new Promise(resolve => setTimeout(resolve, Math.min(70, remainingTime(Math.min(limit, settleBy)))));
  }
}

function completedReply() {
  return continuation
    ? tab.locator(responseSelector).nth(continuation.turns).locator(replyComplete)
    : tab.locator(replyComplete);
}

// A chat whose reply is not read still stops the request and starts the
// cooldown if its document shows a challenge or Google's refusal page.
async function checkForRefusal(chat, deadline) {
  try {
    checkGooglePage((await readDocument(chat, deadline)).href);
  } catch {
    // readDocument and checkGooglePage latch a refusal. A navigation can
    // destroy the read's execution context while the tab handle already
    // reports Google's refusal page, so that address is checked too.
    try {
      checkGooglePage(chat.url());
      if (pageScriptsBlocked && !googleSorry) {
        // Cleanup may still observe a visible challenge through Aside's
        // supported locators. It never repeats the denied page script.
        const warnings = chat.locator(challengeSelector);
        const visible = await withinDeadline(async () => {
          for (let i = 0, count = await warnings.count(); i < count; i++) {
            if (await warnings.nth(i).isVisible()) return true;
          }
          return false;
        }, deadline);
        if (visible) googleSorry = true;
      }
    } catch {
      // A refusal is latched; any other failure leaves the request's outcome.
    }
  }
  if (googleSorry) throw new Error("google_sorry");
}

async function closeQuietly(chat) {
  try {
    await closeOwned(chat);
  } catch {
    // The request's own outcome stands; Aside also closes its tabs when the
    // driver disconnects.
  }
}

// Closes these tabs in order without letting a close that fails or never
// settles hold the request's outcome, and without waiting past the
// restoration deadline, which leaves the REPL call time to return its frame.
async function closeAll(chats) {
  let timer;
  await Promise.race([
    Promise.all(chats.map(closeQuietly)),
    new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, Math.min(finalReadBudget, restorationDeadline - Date.now()))); }),
  ]);
  clearTimeout(timer);
}

function isVerificationFailure(error) {
  return error instanceof Error && (error.message === "account_mismatch" || error.message === "conversation_mismatch" ||
    error.message === "google_sorry" || error.message === "aside_scripts_blocked");
}

async function failSubmit(error, recoverFirst = false) {
  let failure = googleSorry ? new Error("google_sorry") : error;
  const owned = [tab, stalled?.tab];
  // A redirect during a DOM wait can look like a locator failure.
  for (const chat of owned) {
    if (!chat) continue;
    try {
      checkGooglePage(chat.url());
    } catch (pageError) {
      if (pageError instanceof Error && pageError.message === "google_sorry") failure = pageError;
    }
  }
  // Google can also show its challenge at Gemini's own address, in place of
  // the account link or composer a preparation wait timed out on.
  if (!googleSorry) {
    const deadline = Math.min(restorationDeadline, Date.now() + finalReadBudget);
    await Promise.all(owned.filter(chat => chat && !closedTabs.has(chat)).map(chat => checkForRefusal(chat, deadline).catch(() => {})));
    if (googleSorry) failure = new Error("google_sorry");
  }
  // A failure before the replacement can click leaves the first reply eligible
  // for recovery after checking both tabs again.
  if (!cancelled && !continuation && recoverFirst && sentAt !== undefined && !isVerificationFailure(failure)) {
    try {
      if (await resumeFirstChat()) return false;
    } catch (recoveryError) {
      if (isVerificationFailure(recoveryError)) failure = recoveryError;
    }
  }
  tab = stalled?.tab ?? tab;
  await putBack();
  // A close that fails or never settles cannot replace the submit failure.
  await closeAll(owned.filter(Boolean));
  throw failure;
}

function deferSubmit(frame) {
  prepared = true;
  console.log(frame);
  return false;
}

// Aside 2.26.1208's fill inserts all but the last character and then types the
// last one at the caret. After a long multiline insert, Gemini's Quill editor
// leaves the caret short of the end, so that character lands inside the text
// and Aside refuses the draft. Quill needs its own paragraph model, so
// insert its text at the caret in one operation. Plain multiline form input
// is handled by prepareInput before either driver's default fill.
async function enterPrompt(editor, chat, deadline) {
  // A restored form can still contain an unconfirmed earlier request. Preserve it.
  if (!usingSnapshots) {
    const input = await beforeDeadline(() => evaluateBeforeDeadline(() => editor.evaluate(inspectTurn, {
      action: "prepareInput", href: chat.url(), email: request.email, deadline, legacy: !bindEditor,
      prompt: request.prompt.includes("\n") ? request.prompt : undefined,
    }), deadline), deadline, chat);
    if (input === "inserted") return;
    if (input === "existing_draft" || input === "composer_changed") throw conversationMismatch(input);
    if (input === "account_mismatch") throw new Error(input);
  }
  if (request.dedicatedProfile) return beforeDeadline(timeout => editor.fill(request.prompt, { timeout }), deadline, chat);
  await beforeDeadline(timeout => editor.fill("", { timeout }), deadline, chat);
  await withinDeadline(() => chat.keyboard.insertText(request.prompt), deadline);
}

async function prepareDraft(editor) {
  models = undefined;
  if (wanted || request.defaultModeId) {
    try {
      step = "select_model";
      active();
      await (changingPreference = selectWebModel());
    } catch (error) {
      pickerFailure(error);
    }
  } else if (request.listModels || (canResume && !continuation)) {
    try {
      step = "read_picker";
      const picker = await readPicker(() => true);
      canResume &&= picker.levels !== undefined;
      if (request.listModels) models = described(picker);
    } catch (error) {
      if (usingSnapshots) throw error;
      canResume = false;
      // A plain request sends with the mode on screen and lists no modes.
    }
  }
  active();
  if (bindEditor) {
    step = "verify_account_before_fill";
    await verifyDispatchAccount();
  }
  step = "fill_prompt";
  if (snapshotTurn) {
    const expected = savedHref ?? tab.url();
    await withinDeadline(() => snapshotAction(tab, { selector: snapshotEditor, role: "textbox" }, "fill", expected, actionDeadline));
    snapshotRequire(await snapshotTextMatches(tab.locator(snapshotEditor), ":scope > *", request.prompt, actionDeadline));
  } else {
    await enterPrompt(editor, tab, actionDeadline);
    // An unbound request has no other draft check before Send, and a mismatch
    // found here is reported with the step that entered the text. Like every
    // page read, Aside's script refusal and timeouts keep their own reasons.
    if (!request.dedicatedProfile) {
      const entered = await beforeDeadline(() => evaluateBeforeDeadline(() => editor.evaluate(inspectTurn, { action: "entered", prompt: request.prompt, legacy: !bindEditor })));
      if (entered !== true) throw new Error("The composer does not hold the entered prompt");
    }
  }
  step = "verify_account_after_fill";
  await verifyAccount(true);
  if (wanted) {
    step = "apply_model";
    await verifyDispatchAccount();
    const picker = await readWebModel();
    if (!isWantedModel(picker)) {
      if (stalled && await resumeFirstChat()) return false;
      try {
        await (changingPreference = applyWebModel(picker, actionDeadline));
      } catch (error) {
        pickerFailure(error);
      }
    }
  }
  prepared = true;
  return true;
}

async function dismissAfterSend() {
  readyTab = undefined;
  try {
    await closePicker(Math.min(Date.now() + pickerDismissalGrace, replyDeadline));
  } catch (error) {
    if (isVerificationFailure(error)) throw error;
    // The picker may close while the reply starts.
  }
}

globalThis.gemination = {
  get navigations() { return navigations; },
  get googleSorry() { return googleSorry; },
  get step() { return step; },
  // The step and comparison behind the request's conversation_mismatch.
  get mismatch() { return mismatchCheck ? { step: mismatchStep, check: mismatchCheck } : undefined; },
  cancel() {
    cancelled = true;
    if (!cleanup) {
      actionDeadline = Date.now() + restorationBudget;
      let timer;
      cleanup = Promise.race([cancelAndClose(), new Promise(resolve => { timer = setTimeout(resolve, restorationBudget); })])
        .finally(() => clearTimeout(timer));
    }
    return cleanup;
  },

  // Keep the first chat open during replacement preparation and dispatch.
  async prepare(verifiedHistory = false) {
    try {
      active();
      if (verifiedHistory) {
        step = "recheck_history";
        snapshotRequire(snapshotTurn && continuation && pendingHistoryEditor);
        const editor = pendingHistoryEditor;
        pendingHistoryEditor = undefined;
        snapshotTurn.acceptHistory();
        await snapshotTurn.recheckHistory(tab, actionDeadline);
        return await prepareDraft(editor);
      }
      if (usingSnapshots && navigations) throw new Error("aside_scripts_blocked");
      if (continuation && navigations) throw conversationMismatch("continuation_reopened");
      step = "resume_first_chat";
      if (await resumeFirstChat()) return false;
      step = "open_tab";
      const candidate = await openOwnedTab(chatRoot);
      navigations++;
      if (tab) stalled = { tab, models, canResume };
      canResume = request.includeConversation === true;
      tab = candidate;
      active();
      checkGooglePage(tab.url());
      step = "resume_first_chat";
      if (stalled && await resumeFirstChat()) return false;
      step = "read_snapshot";
      await evaluateBeforeDeadline(() => snapshot(tab, { interactive: true }));
      step = "verify_account";
      await verifyAccount(true, savedHref, actionDeadline, true);
      // Select the protected path only at a read-only boundary before any
      // picker change, fill or Send. A late denial cannot replay a mutation.
      if (request.turnNonce && navigations === 1) {
        step = "verify_dispatch_account";
        try { await verifyDispatchAccount(); }
        catch (error) {
          if (!pageScriptsBlocked || error?.message !== "aside_scripts_blocked") throw error;
          snapshotTurn = createSnapshotTurn();
          usingSnapshots = true;
          console.log("GEMINATION_SNAPSHOT/1");
          step = "protected_identity";
          await snapshotIdentity(tab, actionDeadline, tab.url());
        }
      }
      if (continuation) {
        step = "open_saved_chat";
        await (changingPreference = openSavedChat());
        active();
      }
      step = "wait_for_editor";
      const editor = tab.getByRole("textbox", { name: /Gemini/i });
      await beforeDeadline(timeout => editor.waitFor({ state: "visible", timeout: Math.min(12_000, timeout) }));
      if (continuation) {
        step = "verify_history";
        await verifySavedHistory();
        if (snapshotTurn) {
          pendingHistoryEditor = editor;
          console.log("GEMINATION_HISTORY/1 " + JSON.stringify(snapshotTurn.previous));
          return false;
        }
      } else if (bindEditor || snapshotTurn) {
        step = "inspect_chat";
        await inspectChat("history");
      } else {
        step = "check_new_chat";
        if (await tab.locator(responseSelector).count()) throw new Error("expected_new_chat");
      }
      return await prepareDraft(editor);
    } catch (error) {
      return failSubmit(error, true);
    }
  },

  // freshUntil is when the host's cooldown read stops authorizing a
  // replacement's Send, on the clock host and page share. Without it the read
  // counts as stale.
  async submit(cooldown, freshUntil) {
    // Keep the legacy exact 30 s boundary. Bound editors keep their existing
    // exclusive deadline for picker and composer work.
    const deadline = stalled ? replyDeadline - resendSendMargin + Number(!bindEditor) : replyDeadline;
    const freshness = Number.isFinite(freshUntil) ? freshUntil : 0;
    sharedCooldown ||= Boolean(cooldown);
    try {
      step = "check_ready";
      active();
      if (!prepared) throw conversationMismatch("not_prepared");
      prepared = false;
      if (cooldown) {
        // A started first reply is still read. Nothing else is sent.
        if (stalled && await resumeFirstChat(replyDeadline)) return false;
        throw new Error("google_sorry_cooldown");
      }
      // Every wait happens before the host's last cooldown read. The call after
      // that read performs only the document action that sends.
      if (readyTab !== tab) {
        await verifyDispatchAccount(true, savedHref, deadline);
        if (stalled && await resumeFirstChat(deadline)) return false;
        if (stalled && Date.now() < sentAt + resendDecisionDelay) throw new Error("browser_timeout");
        if ((await inspectChat("ready", deadline)).waitingForSend) return deferSubmit("GEMINATION_WAIT_FOR_SEND/1");
        if (wanted) {
          if (!(await (changingPreference = armDispatchPicker(deadline)))) return false;
        } else {
          if (stalled && await resumeFirstChat()) return false;
          readyTab = tab;
        }
        return deferSubmit("GEMINATION_RECHECK_COOLDOWN/1");
      }
      active();
      remainingTime(deadline);
      // The original can start answering while the host rereads the cooldown.
      // One bounded document read of it precedes the send. A read that does
      // not arrive in time returns to the host, which rereads the cooldown.
      if (stalled) {
        try {
          if (await resumeFirstChat(Math.min(deadline, freshness), deadline)) return false;
        } catch (error) {
          if (error?.message !== "browser_timeout" || Date.now() >= deadline) throw error;
          return deferSubmit("GEMINATION_RECHECK_COOLDOWN/1");
        }
      }
    } catch (error) {
      return failSubmit(error, true);
    }

    let result;
    step = "send";
    try {
      result = await inspectChat("send", deadline, tab, stalled ? freshness : undefined);
    } catch (error) {
      // Losing the call's result leaves the click uncertain.
      return failSubmit(error);
    }
    if (result.error) return failSubmit(result.error === "conversation_mismatch" ? pageMismatch(result, "send") : new Error(result.error), true);
    // The document ran the send action after the cooldown read went stale.
    if (result.stale) return deferSubmit("GEMINATION_RECHECK_COOLDOWN/1");
    if (result.waitingForSend) {
      readyTab = undefined;
      return deferSubmit("GEMINATION_WAIT_FOR_SEND/1");
    }
    if (result.pickerDrift || result.pickerClosed) {
      try {
        step = "arm_picker";
        if (!(await (changingPreference = armDispatchPicker(deadline, Boolean(result.pickerDrift))))) return false;
        return deferSubmit("GEMINATION_RECHECK_COOLDOWN/1");
      } catch (error) {
        return failSubmit(error, true);
      }
    }
    sentAt = Date.now();
    if (!continuation) {
      try {
        step = "observe_reply_address";
        observeReplyAddress(tab, tab.url(), false);
      } catch (error) {
        return failSubmit(error);
      }
    }
    // The picker belongs to the account. Finish the one guarded restore
    // before another tab may prepare its draft. putBack memoizes its work
    // so neither finish nor cancellation can restore over a later turn.
    if (request.parallel && (continuation || restoresAtRoot)) {
      const previousDeadline = actionDeadline;
      try {
        if (wanted && readyTab === tab) await dismissAfterSend();
        await checkForRefusal(tab, Math.min(replyDeadline, Date.now() + finalReadBudget));
        await putBack();
        active();
      } catch (error) {
        return failSubmit(error);
      } finally {
        if (!cancelled) actionDeadline = previousDeadline;
      }
    }
    return true;
  },

  // Waits for the reply, prints one GEMINATION_REPLY/1 frame and closes the tab.
  // A shared cooldown lets a started reply finish but closes a stalled chat.
  async finish(cooldown = false) {
    let resend = false;
    let failed = false;
    let preserveConversationTab = false;
    sharedCooldown ||= cooldown;
    try {
      step = "read_reply";
      if (!continuation) observeReplyAddress(tab, tab.url(), false);
      active();
      if (cooldown && !(await chatStarted(tab))) throw new Error("google_sorry_cooldown");
      if (wanted && readyTab === tab) await dismissAfterSend();
      let result;
      if (stalled) {
        const original = stalled;
        const replacement = { tab, models, canResume };
        stalled = undefined;
        raced = [original.tab, replacement.tab];
        let candidates = [original, replacement];
        // An ineligible original stays open until the request ends, so its
        // close cannot hold the replacement's reply.
        if (!(await originalEligible(original))) candidates = [replacement];
        // The first chat to complete is read. While another remains, the whole
        // read gets candidateReadBudget, but never more than half the time
        // left before the reply deadline, so the other chat always keeps at
        // least as much time as the first one spent. A read that fails or runs
        // out leaves the other one to be read within the reply deadline. A
        // refusal, another account or a cancellation still stops the request.
        for (;;) {
          ({ tab, models, canResume } = await firstCompleted(candidates));
          try {
            result = await readReply(candidates.length > 1
              ? Date.now() + Math.min(candidateReadBudget, (replyDeadline - Date.now()) / 2)
              : undefined);
            break;
          } catch (error) {
            if (candidates.length < 2 || Date.now() >= replyDeadline || googleSorry || cancelled || pageScriptsBlocked ||
                error?.message === "account_mismatch") throw error;
            candidates = candidates.filter(chat => chat.tab !== tab);
          }
        }
      } else {
        // Use the completion mark and the composer's generation state before reading the answer.
        const decideAt = sentAt + resendDecisionDelay;
        if (canResend && replyDeadline - decideAt >= resendDecisionMargin) {
          let started = true;
          try {
            await completedReply().waitFor({ state: "attached", timeout: Math.max(1, decideAt - Date.now()) });
          } catch (error) {
            if (!isTimeout(error)) throw error;
            const hasProgress = await chatStarted(tab);
            const now = Date.now();
            started = hasProgress || now < decideAt || replyDeadline - now < resendDecisionMargin;
          }
          if (!started) {
            canResend = false;
            resend = true;
            console.log("GEMINATION_RESEND/1");
            return;
          }
        }
        result = await readReply();
      }
      // The other chat in the race is checked within the reply deadline,
      // leaving restoration its budget.
      for (const chat of raced) {
        if (chat !== tab) await checkForRefusal(chat, Math.min(replyDeadline, Date.now() + finalReadBudget));
      }
      const id = savedChatId(result.href);
      const conversation = (continuation || canResume) && id && result.turns <= 128 ? { id, turns: result.turns } : undefined;
      const resumable = continuation && conversation && !canResume ? false : undefined;
      if (request.persistContinuationTab === true && conversation) {
        retainTab(tab);
        preserveConversationTab = true;
      }
      console.log("GEMINATION_REPLY/1 " + JSON.stringify({ text: result.text, models, conversation, resumable }));
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (!resend) {
        // Every still-open tab the request owns: its own chat, a stalled
        // original that has not entered a race yet, and every raced chat.
        const owned = ownedTabs();
        // When the request fails, including a race that ran out, each of them
        // is checked for Google's refusal before restoration, so a challenge
        // already shown stops it before any cleanup tab opens.
        if (failed && !googleSorry) {
          const deadline = Math.min(restorationDeadline, Date.now() + finalReadBudget);
          await Promise.all(owned.map(chat => checkForRefusal(chat, deadline).catch(() => {})));
        }
        await putBack();
        // The reply frame is already printed; closing never replaces it.
        await closeAll(preserveConversationTab ? owned.filter(chat => chat !== tab) : owned);
        // A refusal seen while restoring the picker still starts the network
        // cooldown, after a reply too.
        if (googleSorry) throw new Error("google_sorry");
        if (snapshotUnsafe && !failed) throw new Error("aside_scripts_blocked");
      }
    }
  },
};
