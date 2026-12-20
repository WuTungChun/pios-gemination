import { beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createContext, Script } from "node:vm";
import { makeMockCli, prepareMockCli, removeMockCliDir } from "./helpers/mock-cli.ts";
import { readAsideProgram } from "../src/aside-program.ts";
import { runDriver as runPageDriver } from "../src/page-driver.ts";
import { longPrompt, scriptRefusals } from "./helpers/snapshot-chat.ts";
import { seeded } from "./helpers/seeded.ts";

beforeAll(prepareMockCli, 120_000);

const email = "owner@example.org";
// A fake composer that holds the text it was given, as the page checks it
// right after entering the prompt.
const enteredComposer = { evaluate: (_read: unknown, spec?: { action?: string }) => spec?.action === "entered" };
const program = new Script(`(async () => {
  request.driverDeadline ??= Date.now() + 115_000;
  ${readAsideProgram()}
})()`);
const pageScript = {
  runInNewContext(state: PageState) {
    state.setTimeout ??= setTimeout;
    state.clearTimeout ??= clearTimeout;
    return program.runInNewContext(state);
  },
};

type PageState = Record<string, unknown> & {
  console?: { log(line: string): void };
  gemination?: { readonly navigations: number; readonly googleSorry: boolean; readonly step?: string; readonly mismatch?: { readonly step: string; readonly check: string }; prepare(): Promise<boolean>; submit(cooldown: boolean, freshUntil?: number): Promise<boolean>; finish(cooldown?: boolean): Promise<void>; cancel(): Promise<void> };
};

type ChatTurn = {
  nodeType: 1; childNodes?: { nodeType: 3; textContent: string }[]; readonly isConnected?: boolean;
  matches(selector: string): boolean; querySelectorAll(selector: string): object[]; getClientRects?(): { width: number; height: number }[];
};

type NavigationType = "push" | "replace" | "traverse";
type NavigationListener = (event: { destination: { url: string }; navigationType: NavigationType }) => void;

type FakeNavigation = {
  addEventListener(type: string, listener: NavigationListener): void;
  removeEventListener(type: string, listener: NavigationListener): void;
  go(url: string, commit: () => void, navigationType?: NavigationType): void;
};

// A document's Navigation API for same-document navigations, as pushState,
// replaceState and history traversal drive it: navigate listeners see the
// destination before the address commits, then currententrychange listeners
// run, each type in registration order. Self-contained: driver-process tests
// serialize it.
function fakeNavigation(): FakeNavigation {
  const listeners = new Map<string, Set<NavigationListener>>();
  const of = (type: string) => listeners.get(type) ?? listeners.set(type, new Set()).get(type)!;
  return {
    addEventListener: (type, listener) => { of(type).add(listener); },
    removeEventListener: (type, listener) => { of(type).delete(listener); },
    go(url, commit, navigationType = "push") {
      const event = { destination: { url }, navigationType };
      for (const listener of [...of("navigate")]) listener(event);
      commit();
      for (const listener of [...of("currententrychange")]) listener(event);
    },
  };
}

type PageWorld = "main" | "isolated";
type EvaluateOptions = { readonly world?: PageWorld };

type ChatTurns = {
  nodes: ChatTurn[];
  bindings: Partial<Record<PageWorld, unknown>>;
  challenge: boolean;
  add(turn: ChatTurn): void;
  ask(prompt: string): void;
  answer(content: () => string | object): void;
  select(selector: string, ownerDocument: object): object[] | undefined;
  Observer: new (callback: (records: { addedNodes: ChatTurn[] }[]) => void) => object;
  navigation: FakeNavigation;
};

// The turns a tab's document shows in document order: Gemini adds the user
// turn it sends, then its response. Like a document's MutationObserver, an
// observer the page starts receives each turn added later in a microtask after
// the mutation. The document's Navigation API reports its same-document
// navigations. The page's binding and any displayed challenge stay with the tab.
function chatTurns(): ChatTurns {
  type Observer = { records: { addedNodes: ChatTurn[] }[]; deliver(): void };
  const observers = new Set<Observer>();
  const chat: ChatTurns = {
    nodes: [],
    bindings: {},
    challenge: false,
    add(turn) {
      chat.nodes.push(turn);
      for (const observer of observers) {
        if (!observer.records.length) queueMicrotask(() => observer.deliver());
        observer.records.push({ addedNodes: [turn] });
      }
    },
    // Self-contained: driver-process tests serialize this fixture into the mock Aside.
    ask(prompt: string) {
      chat.add({ nodeType: 1, childNodes: [{ nodeType: 3, textContent: prompt }], matches: selector => selector.split(", ").includes("user-query"),
        querySelectorAll: () => [], getClientRects: () => [{ width: 120, height: 20 }],
        // A turn the document removed is no longer connected.
        get isConnected() { return chat.nodes.includes(this); } });
    },
    // content returns the response's text or its rendered Markdown root.
    answer(content: () => string | object) {
      const block = () => {
        const value = content();
        return typeof value === "string" ? { childNodes: [{ nodeType: 3, textContent: value }] } : value;
      };
      chat.add({ nodeType: 1, matches: selector => selector === "model-response",
        querySelectorAll: selector => selector === "message-content .markdown" ? [block()] : [] });
    },
    select(selector: string, ownerDocument: object): object[] | undefined {
      selector = selector.replace(/, section\[data-test-id="(?:user-query|model-response)"\]/g, "");
      if (selector === "model-response" || selector === "user-query") return chat.nodes.filter(turn => turn.matches(selector));
      if (selector === "user-query, model-response") return chat.nodes;
      if (!selector.includes("recaptcha")) return undefined;
      return chat.challenge ? [{ ownerDocument, isConnected: true, closest: () => null, getClientRects: () => [{ width: 300, height: 400 }] }] : [];
    },
    Observer: class {
      records: { addedNodes: ChatTurn[] }[] = [];
      constructor(readonly callback: (records: { addedNodes: ChatTurn[] }[]) => void) {}
      deliver() { if (this.records.length) this.callback(this.records.splice(0)); }
      observe() { observers.add(this); }
      takeRecords() { return this.records.splice(0); }
      disconnect() { observers.delete(this); this.records = []; }
    },
    navigation: fakeNavigation(),
  };
  return chat;
}

// address is the document's live location; a click mounts the submitted turn
// unless send reports that the tab left this chat first.
function evaluateInPage<T>(read: (input: never) => T, href: string, {
  label = "Google Account: Example (" + email + ")", ariaLabelledBy, labelledBy, input, send, ready, now = Date.now, document, globals, chat = chatTurns(), address = () => href, world = "main",
}: {
  label?: string | null; ariaLabelledBy?: string | null;
  labelledBy?: Readonly<Record<string, { readonly text: string; readonly inChat?: boolean }>>;
  input?: unknown; send?: () => boolean | void; ready?: () => boolean;
  now?: () => number; document?: object; globals?: object; chat?: ChatTurns; address?: () => string;
  world?: PageWorld;
} = {}): T {
  const account = label === null && ariaLabelledBy == null ? null : {
    getAttribute: (name: string) => name === "aria-label" ? label : name === "aria-labelledby" ? (ariaLabelledBy ?? null) : null,
  };
  const click = () => {
    if (send?.() !== false) chat.ask((input as { prompt?: string } | undefined)?.prompt ?? "");
  };
  // Browser worlds share the DOM, but each has its own JS properties on document.
  // Give the main world's symbol properties distinct keys on the fixture's shared nodes.
  const symbols = world === "isolated" ? Symbol : new Proxy(Symbol, {
    get: (target, key) => key === "for" ? (name: string) => Symbol.for("main world/" + name) : Reflect.get(target, key),
  });
  const page = {
    get [symbols.for("gemination.verifiedTurn")]() { return chat.bindings[world]; },
    set [symbols.for("gemination.verifiedTurn")](binding: unknown) { chat.bindings[world] = binding; },
    getElementById: (id: string) => {
      const target = labelledBy?.[id];
      if (!target) return null;
      return {
        textContent: target.text,
        closest: (selector: string) => target.inChat && selector.includes("user-query") ? {} : null,
      };
    },
    querySelector: (candidate: string) => candidate.startsWith("a.mavatar-footer-left") ? account : null,
    querySelectorAll: (candidate: string): object[] => {
      if (candidate.startsWith("a.mavatar-footer-left")) return account ? [account] : [];
      const turns = chat.select(candidate, page);
      if (turns) return turns;
      if (!candidate.includes("send-button-container") || !send || ready?.() === false) return [];
      return [{ ownerDocument: page, isConnected: true, closest: () => null, getClientRects: () => [{ width: 24, height: 24 }], click }];
    },
  };
  const location = { get href() { return address(); }, get pathname() { return new URL(address()).pathname; } };
  return new Script(`(${read.toString()})(input)`).runInNewContext({
    Node: { TEXT_NODE: 3 }, URL, MutationObserver: chat.Observer, navigation: chat.navigation, ...globals,
    input, location, document: document ?? page, Date: { now }, Symbol: symbols,
    getComputedStyle: (node: { computedStyle?: () => object }) => node?.computedStyle?.() ?? { display: "block", visibility: "visible" },
  });
}

// The host passes the moment its cooldown read goes stale, on the clock it
// shares with the page.
function freshUntil(state: PageState): number {
  return ((state.Date as { now(): number } | undefined) ?? Date).now() + 1_000;
}

async function submitPage(state: PageState): Promise<void> {
  const page = state.gemination;
  if (!page) throw new Error("page program did not load");
  if (await page.prepare()) await dispatchPrepared(state);
}

async function dispatchPrepared(state: PageState): Promise<boolean> {
  const page = state.gemination;
  if (!page) throw new Error("page program did not load");
  const logger = state.console;
  let deferred = false;
  state.console = { log(line) {
    if (line === "GEMINATION_RECHECK_COOLDOWN/1" || line === "GEMINATION_WAIT_FOR_SEND/1") deferred = true;
    else logger?.log(line);
  } };
  try {
    for (let attempt = 0; attempt < 12; attempt++) {
      deferred = false;
      const sent = await page.submit(false, freshUntil(state));
      if (sent || !deferred) return sent;
    }
    throw new Error("fixture never reached dispatch");
  } finally {
    if (logger) state.console = logger;
    else delete state.console;
  }
}

// Runs the page program and its phases as the driver's REPL calls do.
async function runPage(state: PageState): Promise<void> {
  await pageScript.runInNewContext(state);
  await submitPage(state);
  await state.gemination!.finish();
}

const cases = [
  { scenario: "account absent", accounts: [], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "ambiguous signed-in account", accounts: [email, email], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "another account holds through the new tab's account window", accounts: [email], visible: ["other@example.org"], fills: 0, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches after filling", accounts: [email], visible: [email, "other@example.org"], fills: 1, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches while generating", accounts: [email], visible: [email], afterSend: "other@example.org", fills: 1, submissions: 1, tabs: 1, error: "account_mismatch" },
];

test.each(cases)("fails closed when $scenario", async ({ accounts, visible, afterSend, fills, submissions = 0, tabs, error }) => {
  let opened = 0;
  let closed = 0;
  let checks = 0;
  let fillsObserved = 0;
  let sends = 0;
  const own = "Google Account: Example (" + email + ")";
  const label = (check: number) => "Google Account: Example (" + ((sends ? afterSend : visible[check]) ?? email) + ")";
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => accounts.map((addr, i) => ({ email: addr, accountId: i + 1 })) },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      opened++;
      return {
        url: () => url,
        evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, url, { ...options, input, send: () => { sends++; } }),
        locator: (selector: string) => ({
          // The new tab's first check waits for a link naming this account. These labels hold while it waits.
          waitFor: ({ timeout }: { timeout?: number } = {}) => {
            if (selector.includes("[aria-label$=") && label(checks) !== own) throw new Error(`Timeout ${timeout}ms exceeded`);
          },
          count: () => 0,
          getAttribute: () => label(checks++),
        }),
        getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => { fillsObserved++; } }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: () => { closed++; },
  };

  await expect(runPage(browserState)).rejects.toThrow(error);
  expect({ opened, closed, fillsObserved, sends }).toEqual({ opened: tabs, closed: tabs, fillsObserved: fills, sends: submissions });
});

// A tab the request just opened can name another account, or no address, on its
// account link before it names the signed-in account. Its first check waits within
// the account window for a link naming this account. Nothing is entered or clicked
// before that, and a link that never names it still fails closed.
type Settling = { fills: number; clicks: number; closed: number; atMatch?: { fills: number; clicks: number } };

function settlingState(labels: readonly string[], seen: Settling): PageState {
  let shown = 0;
  const settlingTab = (url: string) => ({
    url: () => url,
    evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) =>
      evaluateInPage(read, url, { ...options, input, label: labels[shown] ?? null, send: () => { seen.clicks++; } }),
    locator: (selector: string) => ({
      waitFor: ({ timeout }: { timeout?: number } = {}) => {
        if (!selector.includes("[aria-label$=")) {
          if (labels[shown] === undefined) throw new Error(`Timeout ${timeout}ms exceeded`);
          return;
        }
        // While the check waits, the label moves on to the first one naming this account.
        const named = labels.findIndex((label, index) => index >= shown && label.endsWith("(" + email + ")"));
        if (named < 0) throw new Error(`Timeout ${timeout}ms exceeded`);
        shown = named;
        seen.atMatch = { fills: seen.fills, clicks: seen.clicks };
      },
      count: () => 0,
      getAttribute: () => labels[shown] ?? null,
    }),
    getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => { seen.fills++; } }),
    keyboard: { insertText: () => {} },
  });
  return {
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: settlingTab,
    closeTab: () => { seen.closed++; },
  };
}

test.each([
  { scenario: "another account", first: "Google Account: Example (other@example.org)" },
  { scenario: "no address", first: "Google Account: Example" },
])("enters nothing until the new tab's account link turns from $scenario to this account", async ({ first }) => {
  const seen: Settling = { fills: 0, clicks: 0, closed: 0 };
  const browserState = settlingState([first, "Google Account: Example (" + email + ")"], seen);
  await pageScript.runInNewContext(browserState);
  expect(await browserState.gemination!.prepare()).toBe(true);
  expect(seen).toEqual({ fills: 1, clicks: 0, closed: 0, atMatch: { fills: 0, clicks: 0 } });
});

test.each([
  { scenario: "names another account", labels: ["Google Account: Example (other@example.org)"], error: "account_mismatch" },
  { scenario: "has no address", labels: ["Google Account: Example"], error: "account_mismatch" },
  { scenario: "has no label", labels: [], error: "browser_timeout" },
])("fails closed when the new tab's account link $scenario through the account window", async ({ labels, error }) => {
  const seen: Settling = { fills: 0, clicks: 0, closed: 0 };
  const browserState = settlingState(labels, seen);
  await pageScript.runInNewContext(browserState);
  await expect(browserState.gemination!.prepare()).rejects.toThrow(error);
  expect(seen).toEqual({ fills: 0, clicks: 0, closed: 1 });
});

type LabelledByMap = Readonly<Record<string, { readonly text: string; readonly inChat?: boolean }>>;

function labelledByState({ directLabel = "Google 계정", frames, waitOnLabelledBy = true, failPoll }: {
  readonly directLabel?: string | null;
  readonly frames: readonly LabelledByMap[];
  readonly waitOnLabelledBy?: boolean;
  readonly failPoll?: boolean;
}): { state: PageState; seen: Settling; advance: () => void } {
  let step = 0;
  const seen: Settling = { fills: 0, clicks: 0, closed: 0 };
  const current = () => frames[Math.min(step, frames.length - 1)] ?? {};
  const state: PageState = {
    URL,
    setTimeout,
    clearTimeout,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => ({
      url: () => url,
      evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) =>
        evaluateInPage(read, url, {
          ...options, input, label: directLabel, ariaLabelledBy: Object.keys(current()).join(" "), labelledBy: current(),
          send: () => { seen.clicks++; },
        }),
      locator: (selector: string) => {
        const idMatch = selector.match(/^\[id="([^"]+)"\]$/);
        const scopedMatch = selector.match(/user-query \[id="([^"]+)"\]/);
        return {
          waitFor: ({ timeout }: { timeout?: number } = {}) => {
            if (!waitOnLabelledBy && selector.includes("[aria-label$=")) throw new Error(`Timeout ${timeout}ms exceeded`);
            if (failPoll && selector.includes("[aria-label$=")) {
              step = Math.max(step, 0);
            }
          },
          count: () => {
            if (idMatch?.[1] !== undefined) return current()[idMatch[1]] ? 1 : 0;
            if (scopedMatch?.[1] !== undefined) return current()[scopedMatch[1]]?.inChat ? 1 : 0;
            return 0;
          },
          getAttribute: (name: string) => {
            if (!selector.startsWith("a.mavatar-footer-left")) return null;
            if (name === "aria-label") return directLabel;
            if (name === "aria-labelledby") return Object.keys(current()).join(" ");
            return null;
          },
          textContent: () => (idMatch?.[1] !== undefined ? current()[idMatch[1]]?.text : null) ?? null,
        };
      },
      getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => { seen.fills++; } }),
      keyboard: { insertText: () => {} },
    }),
    closeTab: () => { seen.closed++; },
  };
  return { state, seen, advance: () => { step++; } };
}

test("accepts aria-label='Google 계정' when aria-labelledby resolves this account across split header nodes", async () => {
  const { state, seen } = labelledByState({
    frames: [{
      "ogb-name": { text: `Google 계정: 홍길동 (${email})` },
      "ogb-tier": { text: "Ultra" },
    }],
  });
  await pageScript.runInNewContext(state);
  if (!state.gemination) throw new Error("page program missing");
  expect(await state.gemination.prepare()).toBe(true);
  expect(seen).toEqual({ fills: 1, clicks: 0, closed: 0 });
});

test("waits within the account window when aria-labelledby hydrates from placeholder text to this account", async () => {
  const { state, seen, advance } = labelledByState({
    frames: [
      { "ogb-name": { text: "Google 계정" } },
      { "ogb-name": { text: `Google 계정: 홍길동 (${email})` } },
    ],
  });
  await pageScript.runInNewContext(state);
  if (!state.gemination) throw new Error("page program missing");
  setTimeout(advance, 30);
  expect(await state.gemination.prepare()).toBe(true);
  expect(seen).toEqual({ fills: 1, clicks: 0, closed: 0 });
});

test("a labelled sidebar that keeps showing another account ends with account_mismatch", async () => {
  const { state, seen } = labelledByState({ frames: [{ name: { text: "Other (other@example.org)" } }] });
  let now = 0;
  state.Date = { now: () => now };
  state.setTimeout = (run: () => void, ms: number) => {
    if (ms <= 100) queueMicrotask(() => { now += ms; run(); });
  };
  await pageScript.runInNewContext(state);
  await expect(state.gemination!.prepare()).rejects.toThrow("account_mismatch");
  expect(now).toBe(12_000);
  expect(seen).toEqual({ fills: 0, clicks: 0, closed: 1 });
});

test.each<{ readonly scenario: string; readonly directLabel: string | null; readonly frame: LabelledByMap }>([
  { scenario: "points inside user-query", directLabel: "Google 계정", frame: { "ogb-spoof": { text: `Spoof (${email})`, inChat: true } } },
  { scenario: "conflicts with another address in aria-label", directLabel: "Google Account (other@example.org)", frame: { "ogb-name": { text: `Real (${email})` } } },
  { scenario: "names another account after wait", directLabel: null, frame: { "ogb-name": { text: "Other (other@example.org)" } } },
])("fails closed with account_mismatch when aria-labelledby $scenario", async ({ directLabel, frame }) => {
  const { state, seen } = labelledByState({ directLabel, frames: [frame], waitOnLabelledBy: false });
  await pageScript.runInNewContext(state);
  if (!state.gemination) throw new Error("page program missing");
  await expect(state.gemination.prepare()).rejects.toThrow("account_mismatch");
  expect(seen).toEqual({ fills: 0, clicks: 0, closed: 1 });
});

// An error that is not one of the page's reasons reaches the client as
// browser_session_failed. The page names the step it stopped at, so the
// driver can report the original error with it.
test.each([
  { step: "read_snapshot", failing: "snapshot" },
  { step: "verify_account", failing: "account" },
  { step: "verify_dispatch_account", failing: "evaluate", turnNonce: "gm-" + "a".repeat(32) },
  { step: "wait_for_editor", failing: "editor" },
  { step: "fill_prompt", failing: "fill" },
])("names the preparation step $step when an unexpected error stops it", async ({ step, failing, turnNonce }) => {
  const failure = new TypeError("fixture failure in " + failing);
  const fail = (name: string) => {
    if (name === failing) throw failure;
  };
  let closed = 0;
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture", turnNonce },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => {
      fail("snapshot");
      return { tree: "", diff: "" };
    },
    openTab: (url: string) => ({
      url: () => url,
      evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => {
        fail("evaluate");
        return evaluateInPage(read, url, { ...options, input });
      },
      locator: () => ({
        waitFor: () => fail("account"), count: () => 0,
        getAttribute: () => "Google Account: Example (" + email + ")",
      }),
      getByRole: () => ({ ...enteredComposer, waitFor: () => fail("editor"), fill: () => fail("fill") }),
    }),
    closeTab: () => { closed++; },
  };

  await pageScript.runInNewContext(browserState);
  await expect(browserState.gemination!.prepare()).rejects.toThrow(failure.message);
  expect({ step: browserState.gemination!.step, closed }).toEqual({ step, closed: 1 });
});

const sorryPage = "https://www.google.com/sorry/index?continue=https://gemini.google.com/u/1/app&q=fixture";

test("stops without sending when Google shows its unusual-traffic page instead of Gemini", async () => {
  let opened = 0;
  let closed = 0;
  let touched = 0;
  const closing = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  const browserState: PageState = {
    URL, setTimeout, clearTimeout,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => { touched++; },
    openTab: () => {
      opened++;
      return {
        url: () => sorryPage,
        locator: () => ({ waitFor: () => { touched++; }, count: () => 0, getAttribute: () => { touched++; return null; } }),
        getByRole: () => ({ waitFor: () => { touched++; }, fill: () => { touched++; } }),
      };
    },
    closeTab: () => { closed++; closing.resolve(); return releaseClose.promise; },
  };

  expect(browserState.gemination?.googleSorry).toBeUndefined();
  const running = runPage(browserState);
  await closing.promise;
  expect(browserState.gemination?.googleSorry).toBe(true);
  await browserState.gemination?.cancel();
  releaseClose.resolve();
  await expect(running).rejects.toThrow("google_sorry");
  expect(browserState.gemination?.googleSorry).toBe(true);
  expect({ opened, closed, touched }).toEqual({ opened: 1, closed: 1, touched: 0 });
});

test.each([
  { scenario: "the account is still ready", delayedLocator: true },
  { scenario: "the document shows another account", label: "Google Account: Example (other@example.org)", error: "account_mismatch" },
  { scenario: "the account link disappears", label: null, error: "account_mismatch" },
  { scenario: "the document switches account paths", href: "https://gemini.google.com/u/2/app", error: "account_mismatch" },
  { scenario: "the document redirects to Google unusual traffic", href: sorryPage, error: "google_sorry" },
  { scenario: "the snapshot completes at the page deadline", snapshotTime: 110_000, error: "browser_timeout" },
  { scenario: "the evaluation never completes", evaluationStalls: true, error: "browser_timeout" },
])("checks the current account without a locator wait after preparation when $scenario", async ({ delayedLocator, label, href, snapshotTime, evaluationStalls, error }) => {
  let now = 0;
  let prepared = false;
  let sends = 0;
  let closed = 0;
  const state: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => ({
      // The tab's last reported URL can lag behind the current document.
      url: () => url,
      evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => {
        if (evaluationStalls) return new Promise<T>(() => {});
        const result = evaluateInPage(read, href ?? url, { ...options, label, input, send: () => { sends++; }, now: () => now });
        if (snapshotTime !== undefined) now = snapshotTime;
        return result;
      },
      locator: () => ({
        waitFor: ({ timeout }: { timeout: number }) => {
          if (prepared && delayedLocator) {
            now += timeout;
            throw new Error("locator.waitFor: timed out");
          }
        },
        count: () => 0,
        getAttribute: () => "Google Account: Example (" + email + ")",
      }),
      getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => {} }),
      keyboard: { insertText: () => {} },
    }),
    closeTab: () => { closed++; },
  };
  await pageScript.runInNewContext(state);
  const page = state.gemination!;
  expect(await page.prepare()).toBe(true);
  prepared = true;
  if (evaluationStalls) now = 109_999;

  if (error) await expect(dispatchPrepared(state)).rejects.toThrow(error);
  else await expect(dispatchPrepared(state)).resolves.toBe(true);
  expect({ navigations: page.navigations, sends, closed }).toEqual({ navigations: 1, sends: error ? 0 : 1, closed: error ? 1 : 0 });
});

test("an owned tab that reaches Google's refusal while resizing reports it before closing", async () => {
  const closed: string[] = [];
  let address = savedRoot;
  await expect(runPage({
    URL, request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    openTab: () => ({
      url: () => address,
      setViewportSize() { address = sorryPage; throw new Error("tab navigated"); },
      evaluate() { throw new Error("execution context destroyed"); },
    }),
    closeTab: () => { closed.push(address); },
  })).rejects.toThrow("google_sorry");
  expect(closed).toEqual([sorryPage]);
});

test.each(["account", "editor"])("preserves google_sorry when the $scenario wait redirects before send", async stage => {
  let address = "https://gemini.google.com/u/1/app";
  let sends = 0;
  const closed: string[] = [];
  const redirect = (waitingFor: string) => {
    if (stage !== waitingFor) return;
    address = sorryPage;
    throw new Error("locator.waitFor: timed out");
  };
  await expect(runPage({
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: () => ({
      evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, address, { ...options, input, send: () => { sends++; } }),
      url: () => address,
      locator: () => ({ waitFor: () => redirect("account"), getAttribute: () => "Google Account (" + email + ")" }),
      getByRole: () => ({ waitFor: () => redirect("editor") }),
    }),
    closeTab: () => {
      closed.push(address);
      if (stage === "editor") throw new Error("the session already closed the tab");
    },
  })).rejects.toThrow("google_sorry");
  expect({ sends, closed }).toEqual({ sends: 0, closed: [sorryPage] });
});

test.each(["account", "editor"])("stops with Google's refusal when Gemini shows a challenge at its own address instead of the %s it waits for", async stage => {
  let now = 0;
  const chat = chatTurns();
  chat.challenge = true;
  const closed: string[] = [];
  const timedOut = (waitingFor: string, timeout: number) => {
    if (stage !== waitingFor) return;
    now += timeout;
    throw new Error(`locator.waitFor: Timeout ${timeout}ms exceeded.`);
  };
  await expect(runPage({
    URL, Date: { now: () => now },
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => ({
      url: () => url,
      // The challenge covers the page; no account link is shown.
      evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, url, { ...options, input, chat, label: null, now: () => now }),
      locator: () => ({ waitFor: ({ timeout }: { timeout: number }) => timedOut("account", timeout), count: () => 0, getAttribute: () => "Google Account (" + email + ")" }),
      getByRole: () => ({ waitFor: ({ timeout }: { timeout: number }) => timedOut("editor", timeout), fill: () => {} }),
    }),
    closeTab: (tab: { url(): string }) => { closed.push(tab.url()); },
  })).rejects.toThrow(/^google_sorry$/);
  expect(closed).toEqual([savedRoot]);
});

test.each([
  { stage: "at the resend decision", sentAt: 0 },
  // Too little budget remains for a resend decision, so the page waits with beforeDeadline.
  { stage: "for the rest of the reply", sentAt: 50_000 },
  { stage: "when the reply tab cannot be closed", sentAt: 50_000, closeFails: true },
])("reports google_sorry when the chat turns into Google's unusual-traffic page while waiting $stage", async ({ sentAt, closeFails }) => {
  let now = 0;
  let closed = 0;
  let waits = 0;
  const browserState: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture", allowResend: true },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      let address = url;
      return {
        url: () => address,
        evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, address, { ...options, input, now: () => now, send: () => { sent = true; now = sentAt; } }),
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            if (sent && selector.includes("response-footer")) {
              address = sorryPage;
              waits++;
              throw new Error(`locator.waitFor: timed out after ${timeout}ms waiting for Locator@${selector} to be visible`);
            }
          },
          count: () => 0,
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => {} }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: () => {
      closed++;
      if (closeFails) throw new Error("the session already closed the tab");
    },
  };

  await expect(runPage(browserState)).rejects.toThrow("google_sorry");
  // The page stops at the first wait that ends on Google's page.
  expect({ closed, waits }).toEqual({ closed: 1, waits: 1 });
});

test.each([
  { step: "waitFor", closeFails: false },
  { step: "getAttribute", closeFails: false },
  { step: "getAttribute", closeFails: true },
])("reports final account $step past the reply deadline as browser_timeout (close fails: $closeFails)", async ({ step, closeFails }) => {
  let now = 0;
  let closed = 0;
  const timeouts: (number | undefined)[] = [];
  const timedOut = (method: string, timeout?: number) => {
    timeouts.push(timeout);
    throw new Error(`locator.${method}: timed out after ${timeout}ms`);
  };
  const browserState: PageState = {
    URL,
    Date: { now: () => now },
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      return {
        url: () => url,
        evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, url, { ...options, input, now: () => now, send: () => { sent = true; } }),
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            // The reply completes 500 ms before the deadline.
            if (sent && selector.includes("response-footer")) now = 109_500;
            if (sent && step === "waitFor" && selector.includes("mavatar")) timedOut(step, timeout);
          },
          count: () => Number(sent && selector.startsWith("model-response,")),
          getAttribute: (_name: string, options?: { timeout?: number }) => {
            if (sent && step === "getAttribute") timedOut(step, options?.timeout);
            return "Google Account: Example (" + email + ")";
          },
        }),
        getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => {} }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: () => {
      closed++;
      if (closeFails) throw new Error("the session already closed the tab");
    },
  };

  await expect(runPage(browserState)).rejects.toThrow("browser_timeout");
  expect({ closed, timeouts }).toEqual({ closed: 1, timeouts: [500] });
});

test("opens one chat tab at the account's chat root per request and moves no tab while reading the reply", async () => {
  const opened: string[] = [];
  const output: string[] = [];
  const navigate = () => { throw new Error("unexpected_navigation"); };
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 2 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      opened.push(url);
      let sent = false;
      const chat = chatTurns();
      return {
        url: () => url,
        evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, url, { ...options, input, chat, send: () => {
          sent = true;
          queueMicrotask(() => chat.answer(() => "answer"));
        } }),
        goto: navigate, reload: navigate, goBack: navigate, goForward: navigate,
        locator: (selector: string) => ({
          waitFor: () => {},
          count: () => Number(sent && selector.startsWith("model-response,")),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => {} }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: () => {},
  };

  await pageScript.runInNewContext(browserState);
  await submitPage(browserState);
  expect(opened).toEqual(["https://gemini.google.com/u/2/app"]);
  await browserState.gemination!.finish();
  expect({ opened, output }).toEqual({ opened: ["https://gemini.google.com/u/2/app"], output: ['GEMINATION_REPLY/1 {"text":"answer"}'] });
});

// A minimal element tree for the page's reply renderer, which runs in the tab.
type FakeNode = FakeElement | { nodeType: 3; textContent: string };
type FakeStyle = { readonly display?: string; readonly visibility?: string };

class FakeElement {
  readonly nodeType = 1;
  readonly childNodes: FakeNode[];
  parent?: FakeElement;
  // Set when a document mounts the element: the document that holds it,
  // while it does.
  holder?: () => object | undefined;
  get isConnected(): boolean {
    return this.holder ? this.holder() !== undefined : true;
  }
  get ownerDocument(): object | undefined {
    return this.holder?.();
  }
  constructor(readonly tag: string, readonly attributes: Record<string, string>, children: (FakeNode | string)[], readonly style: FakeStyle = {}) {
    this.childNodes = children.map(child => typeof child === "string" ? { nodeType: 3, textContent: child } : child);
    for (const child of this.childNodes) if (child instanceof FakeElement) child.parent = this;
  }
  // The element itself or its nearest ancestor that matches.
  closest(selectors: string): FakeElement | null {
    return this.matches(selectors) ? this : this.parent?.closest(selectors) ?? null;
  }
  // A browser's computed style: phrasing elements are inline unless styled otherwise.
  computedStyle(): Required<FakeStyle> {
    return {
      display: this.style.display ?? (["a", "b", "code", "em", "i", "mat-icon", "span", "strong"].includes(this.tag) ? "inline" : "block"),
      visibility: this.style.visibility ?? "visible",
    };
  }
  get classList(): string[] {
    return (this.attributes.class ?? "").split(" ").filter(Boolean);
  }
  get textContent(): string {
    return this.childNodes.map(child => child.textContent).join("");
  }
  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }
  // Supports the selector lists the page uses: tag, .class, [attr], [attr="value"] and [attr*="value"].
  matches(selectors: string): boolean {
    return selectors.split(",").some(selector => {
      const [, tag, className, attribute, operator, value] = selector.trim().match(/^([\w-]*)(?:\.([\w-]+))?(?:\[([\w-]+)(?:(\*?)="([^"]*)")?\])?$/)!;
      const actual = this.attributes[attribute];
      return (!tag || tag === this.tag) && (!className || this.classList.includes(className)) &&
        (!attribute || (value === undefined ? attribute in this.attributes : operator ? actual?.includes(value) === true : actual === value));
    });
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      const found = child.matches(selector) ? child : child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  // Angular CDK's visually hidden class clips an element to one pixel, and an
  // element without a box has no rectangles.
  getClientRects(): { width: number; height: number }[] {
    if (this.computedStyle().display === "none") return [];
    return [this.classList.includes("cdk-visually-hidden") ? { width: 1, height: 1 } : { width: 120, height: 20 }];
  }
}

const element = (tag: string, ...children: (FakeNode | string)[]) => new FakeElement(tag, {}, children);
const codeBlock = (text: string) => element("code-block", element("pre", element("code", text)));
const userTurn = (prompt: string) => new FakeElement("user-query", {}, [prompt]);
// Gemini's user turn as rendered: a localized screen-reader label clipped to
// one pixel, an edit control whose icon is text, then one line element per
// prompt line.
const labelledTurn = (prompt: string) => new FakeElement("user-query", {}, [
  new FakeElement("span", { class: "cdk-visually-hidden" }, ["Vous avez dit "]),
  element("button", element("mat-icon", "edit")),
  new FakeElement("div", { class: "query-text" }, prompt.split("\n").map(line => new FakeElement("span", { class: "query-text-line" }, [line]))),
]);
// A document's account link.
function fakeDocument(label: string) {
  return {
    querySelector: (selector: string) => selector.startsWith("a.mavatar-footer-left") ? new FakeElement("a", { "aria-label": label }, []) : null,
  };
}

// Renders root as the reply of a single-chat run and returns its text.
async function renderedReply(root: FakeElement): Promise<string> {
  const output: string[] = [];
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      const chat = chatTurns();
      return {
        url: () => url,
        evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, url, { ...options, input, chat, globals: { Element: FakeElement },
          send: () => {
            sent = true;
            queueMicrotask(() => chat.answer(() => root));
          } }),
        locator: (selector: string) => ({
          waitFor: () => {},
          count: () => Number(sent && selector.startsWith("model-response,")),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => {} }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: () => {},
  };

  await runPage(browserState);
  expect(output).toHaveLength(1);
  return JSON.parse(output[0].slice("GEMINATION_REPLY/1 ".length)).text;
}

test("ignores Gemini's late follow-up suggestion block when rendering a reply", async () => {
  const plain = element("div", element("p", "apple"));
  const suggested = element("div", element("p", "apple"),
    new FakeElement("div", { class: "attachment-container unknown md-has-block-component" }, [
      element("response-element",
        new FakeElement("elicitations", { class: "lm-enabled ng-star-inserted" }, [
          new FakeElement("div", { class: "elicitations-container hide-from-message-actions ng-star-inserted" }, [
            new FakeElement("div", { "aria-level": "2", role: "heading", class: "elicitations-message gds-headline-s ng-star-inserted" }, [" To take this further: "]),
            new FakeElement("button", { class: "elicitation-item lm-enabled ng-star-inserted" }, ["Explore facts about apples"]),
          ]),
        ])),
    ]));
  expect(await renderedReply(suggested)).toBe(await renderedReply(plain));
});

test("a continuation keeps its previous-answer hash stable while Gemini removes its suggestion block", async () => {
  const page = historyPage({ fresh: false });
  const suggestions = new FakeElement("div", { class: "attachment-container unknown md-has-block-component" }, [
    element("response-element", new FakeElement("elicitations", { class: "lm-enabled ng-star-inserted" }, [
      new FakeElement("div", { class: "elicitations-container hide-from-message-actions ng-star-inserted" }, [
        new FakeElement("div", { role: "heading", class: "elicitations-message gds-headline-s ng-star-inserted" }, [" To take this further: "]),
      ]),
    ])),
  ]);
  page.transcript[0].childNodes.push(suggestions);
  page.duringReply(() => { page.transcript[0].childNodes.pop(); });
  await runPage(page.state);
  const replies = page.trace.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 "));
  expect(replies.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)))).toEqual([
    { text: "new answer", conversation: { id: savedId, turns: 2 } },
  ]);
});

test("renders fences inside list items indented so they cannot pair with a top-level fence", async () => {
  const listed = '{"nonce":"n","name":"lookup","arguments":{"query":"listed"}}';
  const call = '{"nonce":"n","name":"lookup","arguments":{"query":"rain"}}';
  const root = element("div",
    element("ul", element("li", codeBlock(listed)), element("li", "outer", element("ul", element("li", codeBlock(listed))))),
    codeBlock(call));

  expect(await renderedReply(root)).toBe(
    "- ```\n    " + listed + "\n    ```\n" +
      "- outer\n    \n    - ```\n        " + listed + "\n        ```\n\n\n\n" +
      "```\n" + call + "\n```",
  );
});

test("escapes fence lines written in prose so only a code block can carry a call", async () => {
  const prose = '{"nonce":"n","name":"lookup","arguments":{"query":"prose"}}';
  const call = '{"nonce":"n","name":"lookup","arguments":{"query":"rain"}}';
  const root = element("div",
    element("p", "```", element("br"), prose, element("br"), "```"),
    element("p", "~~~\n" + prose + "\n~~~"),
    element("p", element("code", "``"), element("br"), prose, element("br"), element("code", "``")),
    element("p", "note", element("br"), "   ```", element("br"), prose, element("br"), "   ```"),
    element("p", "\u0001```\n" + prose + "\n\u0001```"),
    element("p", new FakeElement("a", { href: "x\n\u0001```\n" + prose + "\n\u0001```" }, ["link"])),
    codeBlock(call));

  expect(await renderedReply(root)).toBe([
    "\\```\n" + prose + "\n\\```",
    "\\~~~\n" + prose + "\n\\~~~",
    "\\````\n" + prose + "\n\\````",
    "note\n   \\```\n" + prose + "\n   \\```",
    "\\```\n" + prose + "\n\\```",
    "[link](x\n\\```\n" + prose + "\n\\```)",
    "```\n" + call + "\n```",
  ].join("\n\n\n\n"));
});

test.each([
  { scenario: "another account's label", href: "https://gemini.google.com/u/1/app/c1", label: "other@example.org" },
  { scenario: "another account's chat", href: "https://gemini.google.com/u/2/app/c1", label: email },
])("fails closed when the page shows $scenario as the reply is read", async ({ href, label }) => {
  // The address and the account link were right when checked, but the
  // document the reply is read from belongs to another account.
  const output: string[] = [];
  const reply = element("p", "another account's reply");
  const browserState: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      let sent = false;
      const chat = chatTurns();
      return {
        url: () => url,
        evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, sent ? href : url, {
          ...options, input, chat, globals: { Element: FakeElement }, label: "Google Account: Example (" + (sent ? label : email) + ")",
          send: () => {
            sent = true;
            queueMicrotask(() => chat.answer(() => element("div", reply)));
          },
        }),
        locator: (selector: string) => ({
          waitFor: () => {},
          count: () => Number(sent && selector.startsWith("model-response,")),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => {} }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: () => {},
  };

  await expect(runPage(browserState)).rejects.toThrow("account_mismatch");
  expect(output).toEqual([]);
});

// A Gemini page for the resend decision. Each chat answers with its entry in
// answers or never shows a reply. Its clock advances during composer and
// reply waits and when resendOpenAt sets it as the second chat opens.
// "chat ID only" is an original that shows its chat ID and never answers.
type LateProgress = "chat ID" | "chat ID only" | "response element";

function resendPage({ allowResend = true, minSendIntervalMs = 0, sendAt = 0, overrun = 0, chatId = false, response = false, pending, answers = [], resendOpenAt, progressOnOpen, progressOnDispatch, accountChangesDuringProgressCheck = false, firstFillAt = 0, readyDelay = 0, replacementOnOpen, progressWhilePreparingComposer }: {
  pending?: "busy" | "text" | "query" | "late" | "hidden";
  allowResend?: boolean; minSendIntervalMs?: number; sendAt?: number; overrun?: number; chatId?: boolean; response?: boolean;
  answers?: (string | undefined)[]; resendOpenAt?: number;
  progressOnOpen?: LateProgress; progressOnDispatch?: LateProgress;
  accountChangesDuringProgressCheck?: boolean;
  firstFillAt?: number; readyDelay?: number;
  replacementOnOpen?: { readonly href?: string; readonly label?: string };
  progressWhilePreparingComposer?: LateProgress;
}) {
  let now = 0;
  let lateProgress: LateProgress | undefined;
  let replacementInspected = false;
  let replacementAccountChanged = false;
  let firstHref: string | undefined;
  let firstReplyHref: string | undefined;
  let progressOnSend: LateProgress | undefined;
  let stalledRead: (() => void) | undefined;
  let replacementSendDelay = 0;
  let firstText = "answer from tab-1";
  let redirectFirstDuringRace = false;
  let slowFirstToolbar = false;
  // Chats whose response is still being written: their toolbar wait has not ended yet.
  const writing = new Set<string>();
  // Tabs that are no longer available when the page closes them.
  const failingCloses = new Set<string>();
  // Tabs whose close never settles.
  const hangingCloses = new Set<string>();
  // Tabs whose Stop button stays visible after their toolbar shows.
  const generating = new Set<string>();
  let tieReadHangs = false;
  // How many more toolbar waits find the original's toolbar mounted.
  let firstToolbarWaits: number | undefined;
  let firstAccountHidden = false;
  let firstReplyStalls = false;
  let replacementHref: string | undefined;
  let turnScanDelay = 0;
  let destroyFirstRead = false;
  // A locator wait ends when its timeout passes, after anything that completes
  // sooner. A zero-delay task orders it after the page's pending work; the fake
  // clock then moves to the wait's own expiry.
  const expire = (timeout: number, what: string) => {
    const ends = now + timeout + overrun;
    const { promise, reject } = Promise.withResolvers<never>();
    setTimeout(() => {
      now = Math.max(now, ends);
      reject(new Error(`locator.waitFor: timed out after ${timeout}ms waiting for ${what}`));
    });
    return promise;
  };
  const opened: string[] = [];
  const chats = new Map<string, ChatTurns>();
  const closed: string[] = [];
  const frames: string[] = [];
  const presses: string[] = [];
  const pressTimes: number[] = [];
  const timeouts: number[] = [];
  const state: PageState = {
    URL,
    Date: { now: () => now },
    // A page timer that fires has let its delay pass on the page's clock too,
    // as it would in a browser: a read that never arrives spends its time.
    setTimeout: (callback: () => void, delay = 0) => {
      const due = now + delay;
      return setTimeout(() => {
        now = Math.max(now, due);
        callback();
      }, delay);
    },
    clearTimeout,
    request: { email, prompt: "fixture", allowResend, minSendIntervalMs },
    console: { log: (line: string) => { if (line.startsWith("GEMINATION_")) frames.push(line); } },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      const id = "tab-" + (opened.length + 1);
      let answer = answers[opened.length];
      opened.push(id);
      if (id === "tab-2") {
        if (resendOpenAt !== undefined) now = resendOpenAt;
        if (progressOnOpen) lateProgress = progressOnOpen;
      }
      const first = id === "tab-1";
      const firstProgress = () => first ? lateProgress : undefined;
      const address = first ? url : replacementOnOpen?.href ?? url;
      let sent = false;
      // Gemini puts a chat ID in the address after the turn it sent has mounted.
      let assigned = false;
      let readyAt = 0;
      const href = () => {
        if (!sent) return address;
        if (first && firstHref) return firstHref;
        if (!first && replacementHref) return replacementHref;
        const shown = chatId || firstProgress() === "chat ID" || firstProgress() === "chat ID only";
        return shown && assigned ? address + "/c" + id : address;
      };
      const responseCount = () => Number(sent && (answer !== undefined || response || firstProgress() === "response element"));
      const chat = chatTurns();
      chats.set(id, chat);
      // The replacement's document can take its time listing the user turns it
      // shows while it prepares Send.
      const select = chat.select;
      chat.select = (selector, ownerDocument) => {
        if (first && sent && pending && (pending !== "late" || replacementInspected)) {
          if (pending === "busy" ? selector.includes("progressbar")
            : selector.includes(pending === "query" ? "user-query" : "message-content") && selector.includes("model-thoughts") && !selector.includes("progressbar")) {
            return [{ isConnected: true, ownerDocument, textContent: pending === "busy" ? "" : "Thinking…",
              closest: (query: string) => pending === "hidden" || (pending === "busy" && query.includes(".conversation-container")) ? {} : null,
              getClientRects: () => [{ width: 40, height: 20 }] }];
          }
        }
        if (!first && selector.startsWith("user-query, section") && !selector.includes("model-response") && turnScanDelay) {
          now += turnScanDelay;
          turnScanDelay = 0;
        }
        return select(selector, ownerDocument);
      };
      // A changed address is a same-document navigation the tab's Navigation
      // API reports; its navigate listeners run before the address commits.
      let shownHref = address;
      const showAddress = () => {
        const wasAssigned = assigned;
        assigned = sent;
        const next = href();
        if (next === shownHref) return;
        assigned = wasAssigned;
        chat.navigation.go(next, () => {
          assigned = sent;
          shownHref = next;
        });
      };
      const toolbarShown = () => !writing.has(id) &&
        (answer !== undefined || (firstProgress() !== undefined && firstProgress() !== "chat ID only"));
      const send = () => {
        sent = true;
        presses.push(id);
        now = Math.max(now, sendAt);
        pressTimes.push(now);
      };
      return {
        id,
        url: () => {
          showAddress();
          return href();
        },
        evaluate: <T>(read: (input: never) => T, input?: { action: string }, options?: EvaluateOptions) => {
          showAddress();
          if (first && destroyFirstRead && typeof input === "string") {
            // Google's refusal page replaces the document while it is read.
            destroyFirstRead = false;
            firstHref = sorryPage;
            throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation");
          }
          if (!first) {
            replacementInspected = true;
            if (progressOnDispatch) lateProgress = progressOnDispatch;
            if (input?.action === "send" && progressOnSend) lateProgress = progressOnSend;
            if (input?.action === "send") {
              // The replacement's document runs the queued send action late.
              now += replacementSendDelay;
              replacementSendDelay = 0;
            }
          } else if (input?.action === "progress" && replacementInspected && accountChangesDuringProgressCheck) {
            replacementAccountChanged = true;
          }
          if (first && input?.action === "progress" && stalledRead) {
            // The original document's snapshot does not arrive.
            stalledRead();
            stalledRead = undefined;
            return new Promise<T>(() => {});
          }
          if (first && input?.action === "reply" && firstReplyStalls) {
            // The original's reply evaluation does not arrive.
            return new Promise<T>(() => {});
          }
          // Gemini shows its response after the user turn it sent.
          if (responseCount() && !chat.select("model-response", chat)!.length) chat.answer(() => answer ?? "");
          const label = first ? undefined : replacementAccountChanged ? "Google Account (other@example.org)" : replacementOnOpen?.label;
          const at = () => first && input?.action === "reply" ? firstReplyHref ?? href() : href();
          return evaluateInPage(read, at(), { ...options, input, label, now: () => now, send, chat, address: at, ready: () => {
            if (!first && progressWhilePreparingComposer) lateProgress = progressWhilePreparingComposer;
            now = Math.max(now, readyAt);
            return true;
          } });
        },
        locator: (selector: string) => ({
          waitFor: ({ timeout }: { timeout: number }) => {
            if (first && firstAccountHidden && selector.startsWith("a.mavatar-footer-left")) return expire(timeout, "the account link to be visible");
            if (!selector.includes("response-footer")) return;
            // The original's completion mark detaches once the race has seen it.
            if (first && firstToolbarWaits !== undefined && firstToolbarWaits-- <= 0) return expire(timeout, `Locator@${selector} to be visible`);
            // Google's refusal replaces the original while the chats race.
            if (!first && redirectFirstDuringRace) firstHref = sorryPage;
            if (writing.has(id)) return new Promise<never>(() => {});
            if (firstProgress() && firstProgress() !== "chat ID only") answer = firstText;
            if (answer !== undefined) {
              if (!first || !slowFirstToolbar) return;
              // The original is marked complete, but its wait reports after the replacement's.
              const { promise, resolve } = Promise.withResolvers<void>();
              setTimeout(resolve);
              return promise;
            }
            timeouts.push(timeout);
            return expire(timeout, `Locator@${selector} to be visible`);
          },
          count: () => selector.startsWith("model-response,") ? responseCount()
            : !selector.includes("response-footer") ? 0
            : first && tieReadHangs ? new Promise<number>(() => {}) : Number(toolbarShown()),
          getAttribute: () => "Google Account: Example (" + email + ")",
        }),
        getByRole: (role?: string) => ({ ...enteredComposer,
          waitFor: (options?: { timeout: number }) => role === "button" && generating.has(id) ? expire(options!.timeout, "the Stop button to be hidden") : undefined,
          fill: () => {
            if (first) now = firstFillAt;
            readyAt = now + readyDelay;
          },
        }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: (tab: { id: string }) => {
      closed.push(tab.id);
      if (failingCloses.has(tab.id)) throw new Error("tab " + tab.id + " is no longer available");
      if (hangingCloses.has(tab.id)) return new Promise<void>(() => {});
    },
  };
  return { state, opened, closed, frames, presses, pressTimes, timeouts,
    elapsed: () => now,
    advance: (ms: number) => { now += ms; },
    startFirst: (progress: LateProgress) => { lateProgress = progress; },
    moveFirst: (href: string, replyHref?: string) => { firstHref = href; firstReplyHref = replyHref; },
    challengeFirst: () => { chats.get("tab-1")!.challenge = true; },
    challengeReplacement: () => { chats.get("tab-2")!.challenge = true; },
    // The original starts answering after the page's last read of it, as the replacement clicks Send.
    startFirstOnSend: (progress: LateProgress) => { progressOnSend = progress; },
    stallNextFirstRead: (onRead: () => void) => { stalledRead = onRead; },
    queueReplacementSend: (ms: number) => { replacementSendDelay = ms; },
    keepWriting: (id: string) => { writing.add(id); },
    answerFirstWith: (text: string) => { firstText = text; },
    // The original tab loads its chat again: the new document holds no binding.
    reloadFirst: () => { chats.get("tab-1")!.bindings = {}; },
    redirectFirstDuringRace: () => { redirectFirstDuringRace = true; },
    slowFirstToolbar: () => { slowFirstToolbar = true; },
    failClose: (id: string) => { failingCloses.add(id); },
    hangClose: (id: string) => { hangingCloses.add(id); },
    keepGenerating: (id: string) => { generating.add(id); },
    hangTieRead: () => { tieReadHangs = true; },
    destroyFirstRead: () => { destroyFirstRead = true; },
    unmountFirstToolbarAfterRace: () => { firstToolbarWaits = 1; },
    hideFirstAccount: () => { firstAccountHidden = true; },
    stallFirstReply: () => { firstReplyStalls = true; },
    moveReplacement: (href: string) => { replacementHref = href; },
    delayTurnScan: (ms: number) => { turnScanDelay = ms; },
    bindingOf: (id: string) => chats.get(id)!.bindings.isolated ?? chats.get(id)!.bindings.main,
  };
}

test.each([
  { scenario: "prompt fill reaches the deadline", firstFillAt: 110_000, readyDelay: 0 },
  { scenario: "prompt fill passes the deadline", firstFillAt: 110_001, readyDelay: 0 },
  { scenario: "the composer still needs more time to send", firstFillAt: 109_500, readyDelay: 501 },
])("reports browser_timeout without a first send when $scenario", async ({ firstFillAt, readyDelay }) => {
  const page = resendPage({ firstFillAt, readyDelay });
  await pageScript.runInNewContext(page.state);
  await expect(submitPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ sends: page.presses, closed: page.closed }).toEqual({ sends: [], closed: ["tab-1"] });
});

test("resends once in a new chat when Gemini keeps no trace of the prompt 40 s after sending it", async () => {
  const page = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ frames: page.frames, opened: page.opened, closed: page.closed, timeouts: page.timeouts })
    .toEqual({ frames: ["GEMINATION_RESEND/1"], opened: ["tab-1"], closed: [], timeouts: [40_000] });

  page.frames.length = 0;
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.frames).toEqual(['GEMINATION_REPLY/1 {"text":"answer from tab-2"}']);
  expect({ opened: page.opened, closed: page.closed, presses: page.presses })
    .toEqual({ opened: ["tab-1", "tab-2"], closed: ["tab-2", "tab-1"], presses: ["tab-1", "tab-2"] });
});

test.each([
  { stage: "between calls", progress: "chat ID", extraTab: false },
  { stage: "between calls", progress: "response element", extraTab: false },
  { stage: "while opening the second tab", progress: "chat ID", extraTab: true },
  { stage: "while opening the second tab", progress: "response element", extraTab: true },
  { stage: "while checking the replacement document", progress: "response element", extraTab: true, duringDispatch: true },
  { stage: "as a network cooldown stops the resend", progress: "chat ID", extraTab: false, cooldown: true },
] as const)("reads the first reply when a $progress appears $stage", async scenario => {
  const { progress, extraTab } = scenario;
  const duringDispatch = "duringDispatch" in scenario;
  const page = resendPage({
    answers: [undefined, "answer from tab-2"],
    progressOnOpen: extraTab && !duringDispatch ? progress : undefined,
    progressOnDispatch: duringDispatch ? progress : undefined,
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.frames).toEqual(["GEMINATION_RESEND/1"]);

  if (!extraTab) page.startFirst(progress);
  if (!("cooldown" in scenario)) await submitPage(page.state);
  await page.state.gemination!.finish("cooldown" in scenario);

  expect({ opened: page.opened, closed: page.closed, presses: page.presses, reply: page.frames.at(-1) }).toEqual({
    opened: extraTab ? ["tab-1", "tab-2"] : ["tab-1"], closed: extraTab ? ["tab-2", "tab-1"] : ["tab-1"],
    presses: ["tab-1"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-1"}',
  });
});

test.each(["chat ID", "response element"] as const)("reads a first reply with a %s that starts while the host rechecks the replacement's cooldown", async progress => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  expect(fixture.frames).toEqual(["GEMINATION_RESEND/1", "GEMINATION_RECHECK_COOLDOWN/1"]);

  // The original starts answering after the page hands the send to the host.
  fixture.startFirst(progress);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  await page.finish();
  expect({ presses: fixture.presses, closed: fixture.closed, reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1"], closed: ["tab-2", "tab-1"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-1"}',
  });
});

test("reads a first reply that starts during replacement preparation when the replacement's close never settles", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  fixture.startFirst("response element");
  fixture.hangClose("tab-2");
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  await page.finish();
  expect({ presses: fixture.presses, closed: fixture.closed, reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1"], closed: ["tab-2", "tab-1"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-1"}',
  });
});

// After the replacement sends, the first chat to complete its response is read
// and the other stays open until that reply is verified.
test.each([
  { scenario: "the original shows a response that never completes", progress: "response element", writing: "tab-1", answers: [undefined, "answer from tab-2"], reply: "answer from tab-2" },
  { scenario: "the original shows only a chat ID and never answers", progress: "chat ID only", writing: "tab-1", answers: [undefined, "answer from tab-2"], reply: "answer from tab-2" },
  { scenario: "the original completes first", progress: "response element", writing: "tab-2", answers: [undefined, "answer from tab-2"], reply: "answer from tab-1" },
] as const)("reads whichever chat completes first after the replacement sends when $scenario", async ({ progress, writing, answers, reply }) => {
  const fixture = resendPage({ answers: [...answers] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend(progress);
  fixture.keepWriting(writing);
  await submitPage(fixture.state);
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"' + reply + '"}',
  });
});

// A chat is selected only once its reply verifies; the other one stays a candidate.
test.each([
  { scenario: "the original reloads its chat and completes first", change: (fixture: ReturnType<typeof resendPage>) => fixture.reloadFirst() },
  { scenario: "the original completes first with an empty reply", change: (fixture: ReturnType<typeof resendPage>) => fixture.answerFirstWith("") },
])("reads the replacement's reply when $scenario", async ({ change }) => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("response element");
  await submitPage(fixture.state);
  change(fixture);
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

test("reads the original's reply when its toolbar is visible as the replacement's wait reports first", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("response element");
  fixture.slowFirstToolbar();
  await submitPage(fixture.state);
  await page.finish();
  expect(fixture.frames.at(-1)).toBe('GEMINATION_REPLY/1 {"text":"answer from tab-1"}');
});

// Google's refusal in either chat reaches the gateway at every end of the race.
test.each([
  {
    scenario: "the chat that is not read moves to the unusual-traffic page before its challenge mounts",
    answers: [undefined, "answer from tab-2"], progress: "response element",
    change: (fixture: ReturnType<typeof resendPage>) => { fixture.keepWriting("tab-1"); fixture.redirectFirstDuringRace(); },
  },
  {
    scenario: "neither chat completes and the replacement shows a challenge",
    answers: [], progress: "chat ID only",
    change: (fixture: ReturnType<typeof resendPage>) => fixture.challengeReplacement(),
  },
  {
    scenario: "the chat whose reply completes shows a challenge as it is read",
    answers: [undefined, "answer from tab-2"], progress: "response element",
    change: (fixture: ReturnType<typeof resendPage>) => { fixture.keepWriting("tab-1"); fixture.challengeReplacement(); },
  },
  {
    scenario: "the original shows a challenge at its read after the replacement sends",
    answers: [undefined, "answer from tab-2"], progress: undefined,
    change: (fixture: ReturnType<typeof resendPage>) => fixture.challengeFirst(),
  },
  {
    scenario: "the read of the chat that is not read loses its document to the unusual-traffic page",
    answers: [undefined, "answer from tab-2"], progress: "response element",
    change: (fixture: ReturnType<typeof resendPage>) => { fixture.keepWriting("tab-1"); fixture.destroyFirstRead(); },
  },
] as const)("stops with Google's refusal and closes both chats when $scenario", async ({ answers, progress, change }) => {
  const fixture = resendPage({ answers: [...answers] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  if (progress) fixture.startFirstOnSend(progress);
  await submitPage(fixture.state);
  change(fixture);
  await expect(page.finish()).rejects.toThrow(/^google_sorry$/);
  expect({ googleSorry: page.googleSorry, presses: fixture.presses, closed: [...fixture.closed].sort(), frames: fixture.frames }).toEqual({
    googleSorry: true, presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], frames: ["GEMINATION_RESEND/1"],
  });
});

test("stops with Google's refusal when a single chat shows a challenge instead of its reply and times out", async () => {
  const fixture = resendPage({ allowResend: false, answers: [undefined] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  fixture.challengeFirst();
  await expect(page.finish()).rejects.toThrow(/^google_sorry$/);
  expect({ googleSorry: page.googleSorry, presses: fixture.presses, closed: fixture.closed, frames: fixture.frames })
    .toEqual({ googleSorry: true, presses: ["tab-1"], closed: ["tab-1"], frames: [] });
});

// One candidate cannot spend the other's time to verify its reply.
test.each([
  {
    scenario: "the original's tie-break read does not settle",
    change: (fixture: ReturnType<typeof resendPage>) => { fixture.keepWriting("tab-1"); fixture.hangTieRead(); },
  },
  {
    scenario: "the original's toolbar shows but its Stop button stays visible",
    change: (fixture: ReturnType<typeof resendPage>) => fixture.keepGenerating("tab-1"),
  },
])("reads the replacement's reply when $scenario", async ({ change }) => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("response element");
  change(fixture);
  await submitPage(fixture.state);
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

// Closing a tab never replaces a verified reply.
test("keeps a verified reply when its tab fails to close", async () => {
  const fixture = resendPage({ allowResend: false, answers: ["answer"] });
  await pageScript.runInNewContext(fixture.state);
  fixture.failClose("tab-1");
  await runPage(fixture.state);
  expect({ closed: fixture.closed, frames: fixture.frames }).toEqual({ closed: ["tab-1"], frames: ['GEMINATION_REPLY/1 {"text":"answer"}'] });
});

test("reads the replacement's reply when the ineligible original's close never settles", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("response element");
  await submitPage(fixture.state);
  fixture.reloadFirst();
  fixture.hangClose("tab-1");
  await page.finish();
  expect({ closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

// While the replacement's completed reply is available, the original that won
// the race cannot spend it waiting on any step of its own read.
test.each([
  { scenario: "its toolbar unmounts after the race", change: (fixture: ReturnType<typeof resendPage>) => fixture.unmountFirstToolbarAfterRace() },
  { scenario: "its account link disappears", change: (fixture: ReturnType<typeof resendPage>) => fixture.hideFirstAccount() },
  { scenario: "its reply evaluation does not arrive", change: (fixture: ReturnType<typeof resendPage>) => fixture.stallFirstReply() },
])("reads the replacement's reply when the original wins the race and $scenario", async ({ change }) => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("response element");
  await submitPage(fixture.state);
  change(fixture);
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
}, 10_000);

test("reads the replacement's reply when both chats are ready near the reply deadline and the original's account link disappears", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("response element");
  await submitPage(fixture.state);
  // One second, less than candidateReadBudget, is left before the reply deadline.
  fixture.advance(109_000 - fixture.elapsed());
  fixture.hideFirstAccount();
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

test("reads the replacement's reply when it completes half a second before the reply deadline and the original's tie read does not arrive", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("response element");
  await submitPage(fixture.state);
  // The replacement's reply completes with 500 ms left; the original is still writing.
  fixture.advance(109_500 - fixture.elapsed());
  fixture.keepWriting("tab-1");
  fixture.hangTieRead();
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

test("reads the replacement's reply when it completes half a second before the reply deadline and the original's eligibility read does not arrive", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  await submitPage(fixture.state);
  // The replacement's reply has completed with 500 ms left; the original does not answer its read.
  fixture.advance(109_500 - fixture.elapsed());
  fixture.stallNextFirstRead(() => {});
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

// Every submit follows a prepare; a submit without one is a conversation mismatch.
test("reports a submit failure when the tab's close never settles", async () => {
  const fixture = resendPage({ answers: ["answer"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  fixture.hangClose("tab-1");
  // Awaited directly: with expect().rejects, Bun 1.4 kept waiting on this
  // never-settling promise past the test timeout, so a regressed close would
  // hang the run instead of failing this test.
  const failure = await page.submit(false, freshUntil(fixture.state)).then(() => undefined, (error: unknown) => error);
  expect(failure).toMatchObject({ message: "conversation_mismatch" });
  expect({ presses: fixture.presses, closed: fixture.closed }).toEqual({ presses: ["tab-1"], closed: ["tab-1"] });
});

test("stops with Google's refusal when finish fails its first address check after the replacement sent while the original shows a challenge", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  await submitPage(fixture.state);
  fixture.moveReplacement("https://gemini.google.com/u/2/app");
  fixture.challengeFirst();
  await expect(page.finish()).rejects.toThrow(/^google_sorry$/);
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), frames: fixture.frames }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], frames: ["GEMINATION_RESEND/1"],
  });
});

test("reports browser_timeout without another send when neither chat completes after the replacement sends", async () => {
  const fixture = resendPage({ answers: [] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  fixture.startFirstOnSend("chat ID only");
  await submitPage(fixture.state);
  await expect(page.finish()).rejects.toThrow(/^browser_timeout$/);
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), frames: fixture.frames }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], frames: ["GEMINATION_RESEND/1"],
  });
});

test.each([false, true])("reads the replacement's reply when the original stops answering evaluations after the replacement sends (its tab fails to close %p)", async failingClose => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  await submitPage(fixture.state);
  fixture.stallNextFirstRead(() => {});
  if (failingClose) fixture.failClose("tab-1");
  await page.finish();
  expect({ presses: fixture.presses, closed: [...fixture.closed].sort(), reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], closed: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

test("returns the send to the host when the replacement's queued send action runs after the cooldown read went stale", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  // The replacement's document runs the send action ten seconds after the host's cooldown read.
  fixture.queueReplacementSend(10_000);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  expect({ frames: fixture.frames, presses: fixture.presses }).toEqual({
    frames: ["GEMINATION_RESEND/1", "GEMINATION_RECHECK_COOLDOWN/1", "GEMINATION_RECHECK_COOLDOWN/1"], presses: ["tab-1"],
  });
  await expect(page.submit(true)).rejects.toThrow("google_sorry_cooldown");
  expect(fixture.presses).toEqual(["tab-1"]);
});

test("returns the send to the host when the call that may send reaches the page after the host's cooldown read went stale", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  // The host reads the cooldown; its call enters the page five seconds later.
  const expiry = freshUntil(fixture.state);
  fixture.advance(5_000);
  expect(await page.submit(false, expiry)).toBe(false);
  expect({ frames: fixture.frames, presses: fixture.presses }).toEqual({
    frames: ["GEMINATION_RESEND/1", "GEMINATION_RECHECK_COOLDOWN/1", "GEMINATION_RECHECK_COOLDOWN/1"], presses: ["tab-1"],
  });
});

test("does not click the replacement's Send when its turn scan crosses the Send deadline while the cooldown read is still fresh", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  // A plain replacement must send before 80 001 ms, 30 s before the reply
  // deadline. Its document passes that check at 80 000 ms, then listing its
  // user turns takes 2 ms; the cooldown read stays fresh until 81 000 ms.
  fixture.advance(80_000 - fixture.elapsed());
  fixture.delayTurnScan(2);
  await expect(page.submit(false, freshUntil(fixture.state))).rejects.toThrow(/^browser_timeout$/);
  expect({ presses: fixture.presses, binding: fixture.bindingOf("tab-2"), closed: [...fixture.closed].sort() })
    .toEqual({ presses: ["tab-1"], binding: undefined, closed: ["tab-1", "tab-2"] });
});

test("returns the send to the host when the replacement's setup before Send crosses the cooldown read's expiry", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  // Listing the document's user turns before Send takes the rest of the second.
  fixture.delayTurnScan(1_000);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  expect({ frames: fixture.frames, presses: fixture.presses, binding: fixture.bindingOf("tab-2") }).toEqual({
    frames: ["GEMINATION_RESEND/1", "GEMINATION_RECHECK_COOLDOWN/1", "GEMINATION_RECHECK_COOLDOWN/1"], presses: ["tab-1"], binding: undefined,
  });
  // A fresh cooldown read then sends once, and that turn's reply is read.
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(true);
  await page.finish();
  expect({ presses: fixture.presses, reply: fixture.frames.at(-1) }).toEqual({
    presses: ["tab-1", "tab-2"], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

test("returns the send to the host when the final read of the original chat does not arrive", async () => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  // Another gateway records a cooldown while the original's snapshot is outstanding.
  let cooldown = false;
  fixture.stallNextFirstRead(() => { cooldown = true; });
  expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
  expect(fixture.frames).toEqual(["GEMINATION_RESEND/1", "GEMINATION_RECHECK_COOLDOWN/1", "GEMINATION_RECHECK_COOLDOWN/1"]);
  await expect(page.submit(cooldown)).rejects.toThrow("google_sorry_cooldown");
  expect(fixture.presses).toEqual(["tab-1"]);
});

test.each(["while the host rechecks the replacement's cooldown", "after the replacement sends"] as const)("stops with Google's refusal when the replacement shows a challenge as the original reply is recovered %s", async stage => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  if (stage === "after the replacement sends") {
    fixture.startFirstOnSend("response element");
    await submitPage(fixture.state);
    fixture.challengeReplacement();
    await expect(page.finish()).rejects.toThrow(/^google_sorry$/);
  } else {
    expect(await page.prepare()).toBe(true);
    expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
    fixture.startFirst("response element");
    fixture.challengeReplacement();
    await expect(page.submit(false, freshUntil(fixture.state))).rejects.toThrow(/^google_sorry$/);
  }
  expect(page.googleSorry).toBe(true);
  expect(fixture.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 "))).toEqual([]);
});

test.each(["at the resend decision", "while the replacement prepares", "while the host rechecks the replacement's cooldown"] as const)("stops every send when the stalled original chat shows a challenge %s", async stage => {
  const fixture = resendPage({ answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  if (stage === "at the resend decision") {
    fixture.challengeFirst();
    await expect(page.finish()).rejects.toThrow(/^google_sorry$/);
  } else {
    await page.finish();
    expect(fixture.frames).toEqual(["GEMINATION_RESEND/1"]);
    if (stage === "while the replacement prepares") {
      fixture.challengeFirst();
      await expect(page.prepare()).rejects.toThrow(/^google_sorry$/);
    } else {
      expect(await page.prepare()).toBe(true);
      expect(await page.submit(false, freshUntil(fixture.state))).toBe(false);
      fixture.challengeFirst();
      await expect(page.submit(false, freshUntil(fixture.state))).rejects.toThrow(/^google_sorry$/);
    }
  }
  expect(page.googleSorry).toBe(true);
  expect(fixture.presses).toEqual(["tab-1"]);
  expect(fixture.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 "))).toEqual([]);
});

test.each([
  { replacementOnOpen: { href: "https://gemini.google.com/u/2/app" } },
  { replacementOnOpen: { label: "Google Account (other@example.org)" } },
])("validates a newly opened replacement before recovering a late first reply %p", async ({ replacementOnOpen }) => {
  const fixture = resendPage({ progressOnOpen: "chat ID", replacementOnOpen });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();

  await expect(page.prepare()).rejects.toThrow("account_mismatch");
  expect({ sends: fixture.presses, closed: fixture.closed, frames: fixture.frames }).toEqual({
    sends: ["tab-1"], closed: ["tab-2", "tab-1"], frames: ["GEMINATION_RESEND/1"],
  });
});

test.each([500, 2_000])("keeps a legacy reply that starts during replacement readiness in %i ms", async readyDelay => {
  const fixture = resendPage({ resendOpenAt: 79_000, readyDelay, progressWhilePreparingComposer: "response element" });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  await submitPage(fixture.state);
  await page.finish();

  expect({ sends: fixture.presses, closed: fixture.closed, frames: fixture.frames }).toEqual({
    sends: ["tab-1"], closed: ["tab-2", "tab-1"], frames: ["GEMINATION_RESEND/1", 'GEMINATION_REPLY/1 {"text":"answer from tab-1"}'],
  });
});

test("allows a stalled legacy chat to be replaced after a root query or fragment change", async () => {
  const fixture = resendPage({ answers: [undefined, "replacement reply"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  fixture.moveFirst("https://gemini.google.com/u/1/app?view=chat#section");
  await page.finish();
  await submitPage(fixture.state);
  await page.finish();

  expect({ sends: fixture.presses, frames: fixture.frames }).toEqual({
    sends: ["tab-1", "tab-2"], frames: ["GEMINATION_RESEND/1", 'GEMINATION_REPLY/1 {"text":"replacement reply"}'],
  });
});

test.each([false, true])("reads a legacy reply only from its assigned chat ID (changed %p)", async changed => {
  const fixture = resendPage({ answers: ["original reply"] });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  const href = "https://gemini.google.com/u/1/app/original";
  fixture.moveFirst(href, changed ? "https://gemini.google.com/u/1/app/other" : href + "#section");

  if (changed) await expect(page.finish(true)).rejects.toThrow("conversation_mismatch");
  else await page.finish(true);
  expect(fixture.presses).toEqual(["tab-1"]);
  expect(fixture.frames).toEqual(changed ? [] : ['GEMINATION_REPLY/1 {"text":"original reply"}']);
});

test("rejects a same-address account switch during the final first-chat progress check", async () => {
  const fixture = resendPage({ accountChangesDuringProgressCheck: true });
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  expect(await page.prepare()).toBe(true);

  await expect(page.submit(false, freshUntil(fixture.state))).rejects.toThrow("account_mismatch");
  expect({ sends: fixture.presses, closed: [...fixture.closed].sort() })
    .toEqual({ sends: ["tab-1"], closed: ["tab-1", "tab-2"] });
});

test("hidden generation markers do not suppress a lost-send retry", async () => {
  const page = resendPage({ pending: "hidden", answers: [undefined, "answer from tab-2"] });
  await runPage(page.state);
  expect(page.frames).toEqual(["GEMINATION_RESEND/1"]);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.presses).toEqual(["tab-1", "tab-2"]);
});

test("generation that starts during replacement setup cancels the second send", async () => {
  const page = resendPage({ pending: "late" });
  await runPage(page.state);
  expect(page.frames).toEqual(["GEMINATION_RESEND/1"]);
  await submitPage(page.state);
  await expect(page.state.gemination!.finish()).rejects.toThrow("browser_timeout");
  expect(page.presses).toEqual(["tab-1"]);
});

test.each([
  { scenario: "a user query is visible before a response mounts", options: { pending: "query" as const }, timeouts: [40_000, 70_000] },
  { scenario: "a reply is visibly busy before the response mounts", options: { pending: "busy" as const }, timeouts: [40_000, 70_000] },
  { scenario: "thinking text has started streaming", options: { pending: "text" as const }, timeouts: [40_000, 70_000] },
  { scenario: "the chat has an ID", options: { chatId: true }, timeouts: [40_000, 70_000] },
  { scenario: "the chat shows a response", options: { response: true }, timeouts: [40_000, 70_000] },
  { scenario: "the request allows no resend", options: { allowResend: false }, timeouts: [110_000] },
  // The decision would come 40 s before the reply deadline, too late for a resend to answer.
  { scenario: "the prompt was sent too late for a resend", options: { sendAt: 30_000 }, timeouts: [80_000] },
  { scenario: "the decision comes too late for a resend", options: { overrun: 30_000 }, timeouts: [40_000, 40_000] },
  { scenario: "a 90 s minimum send interval cannot fit the original reply deadline", options: { minSendIntervalMs: 90_000 }, timeouts: [110_000] },
])("keeps waiting in the first chat when $scenario", async ({ options, timeouts }) => {
  const page = resendPage(options);
  await expect(runPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ frames: page.frames, opened: page.opened, closed: page.closed, timeouts: page.timeouts })
    .toEqual({ frames: [], opened: ["tab-1"], closed: ["tab-1"], timeouts: [...timeouts] });
});

test("sends the prompt at most twice and reports browser_timeout when the second chat does not answer either", async () => {
  const page = resendPage({});
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await submitPage(page.state);
  await expect(page.state.gemination!.finish()).rejects.toThrow("browser_timeout");
  expect({ frames: page.frames, closed: page.closed, presses: page.presses, timeouts: page.timeouts }).toEqual({
    frames: ["GEMINATION_RESEND/1"], closed: ["tab-2", "tab-1"], presses: ["tab-1", "tab-2"], timeouts: [40_000, 70_000, 70_000],
  });
});

test("waits for a longer minimum send interval before pressing Enter on the resend", async () => {
  const page = resendPage({ minSendIntervalMs: 60_000, answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ sends: page.pressTimes, reply: page.frames.at(-1) }).toEqual({
    sends: [0, 60_000], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

test.each([
  { scenario: "the second tab opens too late", resendOpenAt: 85_000, readyDelay: 0 },
  { scenario: "the composer wait consumes the reply margin", resendOpenAt: 79_000, readyDelay: 2_000 },
])("reports browser_timeout without a second send when $scenario", async ({ resendOpenAt, readyDelay }) => {
  const page = resendPage({ resendOpenAt, readyDelay });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await expect(submitPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ frames: page.frames, closed: page.closed.sort(), presses: page.presses })
    .toEqual({ frames: ["GEMINATION_RESEND/1"], closed: ["tab-1", "tab-2"], presses: ["tab-1"] });
});

test("can send again when composer readiness leaves exactly 30 seconds for the reply", async () => {
  const page = resendPage({ resendOpenAt: 79_000, readyDelay: 1_000, answers: [undefined, "answer from tab-2"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();

  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ sends: page.pressTimes, reply: page.frames.at(-1) }).toEqual({
    sends: [1_000, 80_000], reply: 'GEMINATION_REPLY/1 {"text":"answer from tab-2"}',
  });
});

// A Gemini page with its model picker. The checked model is the account's
// choice, which all its tabs share. userChoice is a model the user checks in
// another tab while Gemini replies; a sticky picker keeps its checked model
// whatever is clicked; picker false shows no model picker at all. A mode in
// levels shows a thinking level row whose submenu opens on click unless
// submenu is false; each such mode starts at level, a sticky level keeps its
// selection, and userLevel is a level the user picks while Gemini replies.
const pickerModes = [
  { id: "1111111111111111", label: "Primary" },
  { id: "2222222222222222", label: "Quick" },
  { id: "3333333333333333", label: "Carbon" },
];
const [primary, quick, carbon] = pickerModes;
const quickLevels = ["Low", "Medium", "High"];
// The reply frame lists the thinking levels of the mode that was checked.
const listedReply = (text: string, checkedMode?: { id: string }, thinking?: string[]) => "GEMINATION_REPLY/1 " + JSON.stringify({
  text, models: pickerModes.map(mode => mode === checkedMode && thinking ? { ...mode, thinking } : mode),
});
// After putting the account's picker back, the page reports the mode and level
// the picker then shows. level is null for a mode without levels or with a
// level submenu that could not be read; levelsRead is false in the latter case.
const restoredFrame = (mode: { id: string }, level: string | null, levelsRead = true) => "GEMINATION_RESTORED/1 " + JSON.stringify({ mode: mode.id, level, levelsRead });

type PickerChange = {
  readonly during: "mode read" | "mode reopen" | "reopened level read";
  readonly account?: string;
  readonly href?: string;
  readonly mode?: string;
  readonly level?: string;
};

type PickerSelectionChange = { readonly mode?: string; readonly label?: string; readonly thinking?: string };

// Gemini's model picker, mirroring the structure its signed-in page rendered on
// 2026-12-03. The mode menu button shows the checked mode in
// .picker-primary-text. The open menu is a gem-menu in a .cdk-overlay-pane: each
// mode is a gem-menu-item[role="menuitemradio"][data-mode-id], and a mode with
// thinking levels adds a gem-menu-item[role="menuitem"][value="thinking_level"]
// row that names its submenu by aria-controls. That submenu is another gem-menu,
// nested in the menu inside its own .cdk-overlay-pane and hidden until the row
// opens it; its levels are gem-menu-item[role="menuitemradio"] without a mode ID.
// Every item names itself in the .label of its .label-container, beside a
// .sublabel description; the selected item carries the selected class,
// aria-checked="true" and a leading check icon. The page's selectors run against
// this tree, so one that misses the real structure finds nothing here either.
type PickerTarget =
  | { readonly kind: "button" }
  | { readonly kind: "row" }
  | { readonly kind: "mode"; readonly id: string }
  | { readonly kind: "level"; readonly label: string };

type SimpleSelector = {
  tag?: string;
  readonly ids: string[];
  readonly classes: string[];
  readonly groups: { negate: boolean; selectors: ComplexSelector[] }[];
  readonly attributes: { readonly name: string; readonly op?: string; readonly value?: string }[];
};
// combinators[i] joins parts[i] and parts[i + 1].
type ComplexSelector = { readonly parts: SimpleSelector[]; readonly combinators: string[] };

function pickerPage({
  webModel, listModels, picker = true, sticky = false, userChoice, otherAccountAfterSend = false, fillError, afterFill, answers = ["answer"],
  checkedMode = primary, levels = { [quick.id]: quickLevels }, level = "Low", submenu = true, stickyLevel = false, userLevel, afterLevelRestore,
  levelClickCloses = true, ariaLevels = false, menuId = "ng-menu-a34718-2", extraItem,
  replacementFails, closeFails = false, onFill, pickerChange, accountChangesBeforeChoice = false,
  onPickerOpen, onPickerEscape, onCheckedModeRead, visiblePage,
  onModeRead, beforeMenuInput,
  onLevelRead, onLevelChecked, onComposerReady,
  allowResend = true, elapsedBeforePage = 0, menuReadyAt = 0, periodicAt,
  replacementHrefOnFill, replacementAccountOnFill, slowPreparation,
}: {
  webModel?: { id: string; label: string; thinking?: string }; listModels?: boolean; picker?: boolean; sticky?: boolean;
  userChoice?: string; otherAccountAfterSend?: boolean; fillError?: string; answers?: readonly (string | undefined)[];
  afterFill?: PickerSelectionChange & { readonly account?: string };
  checkedMode?: { id: string }; levels?: Record<string, readonly string[]>; level?: string; submenu?: boolean; stickyLevel?: boolean; userLevel?: string;
  afterLevelRestore?: { mode?: string; account?: string };
  levelClickCloses?: boolean; ariaLevels?: boolean; menuId?: string;
  extraItem?: { readonly id: string; readonly label: string };
  beforeMenuInput?: (tab: string, action: "button" | "row" | "Escape") => void;
  replacementFails?: "first progress check" | "openTab" | "second progress check"; closeFails?: boolean;
  onFill?: (tab: string) => void;
  onPickerOpen?: (tab: string) => void;
  onPickerEscape?: () => void;
  onCheckedModeRead?: () => void;
  visiblePage?: (tab: string) => { href: string; email: string };
  onModeRead?: () => void;
  onLevelRead?: () => void;
  onLevelChecked?: (label: string) => void;
  // false: the composer's Send button is not available yet.
  onComposerReady?: (tab: string) => boolean | void;
  pickerChange?: PickerChange;
  accountChangesBeforeChoice?: boolean;
  allowResend?: boolean;
  elapsedBeforePage?: number;
  menuReadyAt?: number;
  periodicAt?: number;
  replacementHrefOnFill?: string;
  replacementAccountOnFill?: string;
  slowPreparation?: "fill" | "account visibility" | "account label";
} = {}) {
  // The picker's elements and a selector engine over them, kept inside this
  // function because driver-process tests serialize it into the mock Aside.
  const parsedSelectors = new Map<string, ComplexSelector[]>();

  // Parses the selector syntax the page uses: type, #id, .class and [name],
  // [name="v"], [name^="v"], [name$="v"] or [name*="v"] compounds joined by descendant or child
  // combinators, with * and :is()/:not() groups. Anything else fails the test.
  function parseSelectorList(list: string): ComplexSelector[] {
    const known = parsedSelectors.get(list);
    if (known) return known;
    const result: ComplexSelector[] = [];
    let complex: ComplexSelector = { parts: [], combinators: [] };
    let compound: SimpleSelector | undefined;
    let combinator: string | undefined;
    const close = () => {
      if (!compound) return;
      if (complex.parts.length) complex.combinators.push(combinator ?? " ");
      complex.parts.push(compound);
      compound = undefined;
      combinator = undefined;
    };
    const pattern = /(\s*,\s*)|(\s*>\s*)|(\s+)|([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:(\^=|\$=|\*=|=)"([^"]*)")?\]|:(is|not)\(/y;
    while (pattern.lastIndex < list.length) {
      const match = pattern.exec(list);
      if (!match) throw new Error("unsupported selector: " + list);
      const [, comma, child, space, tag, id, className, name, op, value, group] = match;
      if (comma !== undefined) {
        close();
        result.push(complex);
        complex = { parts: [], combinators: [] };
      } else if (child !== undefined) {
        close();
        combinator = ">";
      } else if (space !== undefined) {
        close();
        combinator ??= " ";
      } else {
        compound ??= { ids: [], classes: [], attributes: [], groups: [] };
        if (group) {
          const start = pattern.lastIndex;
          const delimiters = /"(?:\\.|[^"\\])*"|[()]/g;
          delimiters.lastIndex = start;
          let depth = 1;
          while (depth) {
            const token = delimiters.exec(list)?.[0];
            if (!token) throw new Error("unterminated selector: " + list);
            if (token === "(") depth++;
            if (token === ")") depth--;
          }
          pattern.lastIndex = delimiters.lastIndex;
          compound.groups.push({ negate: group === "not", selectors: parseSelectorList(list.slice(start, pattern.lastIndex - 1)) });
        }
        if (tag && tag !== "*") compound.tag = tag.toLowerCase();
        if (id) compound.ids.push(id);
        if (className) compound.classes.push(className);
        if (name) compound.attributes.push({ name, op, value });
      }
    }
    close();
    result.push(complex);
    parsedSelectors.set(list, result);
    return result;
  }

  function compoundMatches(node: PickerNode, simple: SimpleSelector): boolean {
    if (simple.tag !== undefined && node.tag !== simple.tag) return false;
    if (simple.ids.some(id => node.id !== id)) return false;
    if (simple.groups.some(group => group.selectors.some(s => complexMatches(node, s)) === group.negate)) return false;
    if (simple.classes.some(name => !node.classList.contains(name))) return false;
    return simple.attributes.every(({ name, op, value = "" }) => {
      const actual = node.getAttribute(name);
      if (actual === null) return false;
      if (op === undefined) return true;
      return op === "=" ? actual === value : op === "^=" ? actual.startsWith(value) : op === "$=" ? actual.endsWith(value) : actual.includes(value);
    });
  }

  function complexMatches(node: PickerNode, selector: ComplexSelector, index = selector.parts.length - 1): boolean {
    if (!compoundMatches(node, selector.parts[index]!)) return false;
    if (index === 0) return true;
    if (selector.combinators[index - 1] === ">") return node.parent !== undefined && complexMatches(node.parent, selector, index - 1);
    for (let at = node.parent; at; at = at.parent) {
      if (complexMatches(at, selector, index - 1)) return true;
    }
    return false;
  }

  // An element of the picker. Its document is the tab's current one, and a click
  // acts on the picker as the item would.
  class PickerNode {
    parent: PickerNode | undefined;
    readonly children: PickerNode[] = [];
    readonly text: string;
    hidden = false;
    documentOf: () => object = () => ({});
    onClick: (() => void) | undefined;
    onEscape: (() => void) | undefined;
    left = 0;
    constructor(readonly tag: string, readonly attributes: Readonly<Record<string, string>>,
      content: readonly (PickerNode | string)[] = [], readonly target?: PickerTarget) {
      let text = "";
      for (const child of content) {
        if (typeof child === "string") {
          text += child;
        } else {
          child.parent = this;
          this.children.push(child);
        }
      }
      this.text = text;
    }
    get id(): string { return this.attributes.id ?? ""; }
    get classList() {
      const names = (this.attributes.class ?? "").split(/\s+/);
      return { contains: (name: string) => names.includes(name) };
    }
    get ownerDocument(): object { return this.documentOf(); }
    get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
    get isConnected(): boolean { return true; }
    // Hidden while it or an ancestor is hidden.
    get visible(): boolean {
      for (let node: PickerNode | undefined = this; node; node = node.parent) if (node.hidden) return false;
      return true;
    }
    // The element and its descendants in document order.
    get subtree(): PickerNode[] { return [this, ...this.children.flatMap(child => child.subtree)]; }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
    getBoundingClientRect() { return { left: this.left, top: 0, width: 24, height: 24 }; }
    getClientRects(): { width: number; height: number }[] { return this.visible ? [{ width: 24, height: 24 }] : []; }
    matches(selector: string): boolean { return parseSelectorList(selector).some(complex => complexMatches(this, complex)); }
    querySelectorAll(selector: string): PickerNode[] { return this.subtree.slice(1).filter(node => node.matches(selector)); }
    querySelector(selector: string): PickerNode | null { return this.querySelectorAll(selector)[0] ?? null; }
    closest(selector: string): PickerNode | null {
      for (let node: PickerNode | undefined = this; node; node = node.parent) if (node.matches(selector)) return node;
      return null;
    }
    contains(other: unknown): boolean {
      for (let node = other as PickerNode | undefined; node; node = node.parent) if (node === this) return true;
      return false;
    }
    click(): void { this.onClick?.(); }
    dispatchEvent(event: KeyboardEvent): void {
      if (event.type === "keydown" && event.key === "Escape" && event.bubbles) this.onEscape?.();
    }
  }

  let now = elapsedBeforePage;
  const menuAttempts: number[] = [];
  const panelKeys: string[] = [];
  let checked = checkedMode.id;
  let open = false;
  let submenuOpen = false;
  let labelAfterFill: string | undefined;
  let lateFirstReply: string | undefined;
  let replacementOpenFailed = false;
  let preparationDelayed = false;
  const trace = {
    opened: [] as string[], closed: [] as string[], frames: [] as string[], fills: [] as string[],
    sends: [] as string[], choices: [] as string[], menuClicks: 0,
  };
  // The clicked levels, the level each prompt was sent with, each mode's
  // selected level and how often a level submenu was opened.
  const thinking = {
    choices: [] as string[], sent: [] as string[], opens: 0,
    selected: Object.fromEntries(Object.keys(levels).map(id => [id, level])) as Record<string, string>,
  };
  // The tab of each mode or level click, in order.
  const clickedIn: string[] = [];
  // Tabs whose close never settles.
  const hangingCloses = new Set<string>();
  const changeSelection = ({ mode, label, thinking: newLevel }: PickerSelectionChange) => {
    if (mode) checked = mode;
    if (label) labelAfterFill = label;
    if (newLevel) thinking.selected[checked] = newLevel;
  };
  const timedOut = (step: string): never => { throw new Error(`locator.${step}: Timeout 4000ms exceeded.`); };
  const delayPreparation = (step: NonNullable<typeof slowPreparation>, timeout: number | undefined) => {
    if (step !== slowPreparation || preparationDelayed) return;
    preparationDelayed = true;
    now += timeout ?? 30_000;
    timedOut(step);
  };
  const menuItems = extraItem ? [...pickerModes, extraItem] : pickerModes;
  const modeLabel = (mode: { id: string; label: string }) => mode.id === webModel?.id ? labelAfterFill ?? mode.label : mode.label;
  // The picker while the account checks shown: the mode menu button, and with
  // menu the open menu, whose level submenu is shown with submenu. ariaLevels
  // marks the selected level with aria-checked alone.
  const pickerTree = ({ shown, menu, submenu: submenuShown, button }: { shown: string; menu: boolean; submenu: boolean; button: boolean }): PickerNode[] => {
    const node = (tag: string, classes: string, attributes: Record<string, string> = {}, content: (PickerNode | string)[] = [], target?: PickerTarget) =>
      new PickerNode(tag, classes ? { class: classes, ...attributes } : attributes, content, target);
    const icon = (name: string, attributes: Record<string, string> = {}) => node("gem-icon", "ng-star-inserted", attributes, [
      node("mat-icon", "mat-icon notranslate lm-icon-m lumi-symbols mat-ligature-font mat-icon-no-color ng-star-inserted",
        { role: "img", "aria-hidden": "true", "data-mat-icon-type": "font", "data-mat-icon-name": name, "data-mat-icon-namespace": "lumi-symbols" }),
    ]);
    const itemContent = (name: string, description: string | undefined, selected: boolean | undefined, trailing: PickerNode[] = []) =>
      node("gem-menu-item-content", selected === undefined ? "ng-star-inserted" : (selected ? "selected " : "") + "checkmark-only ng-star-inserted", {}, [
        node("div", "leading-container ng-star-inserted", {}, selected ? [icon("check", { "aria-label": "선택됨" })] : []),
        node("div", "label-container", {}, [
          node("span", "label", {}, [" " + name + " "]),
          ...(description === undefined ? [] : [node("div", "sublabel ng-star-inserted", {}, [description])]),
        ]),
        node("div", "trailing-container", {}, trailing),
      ]);
    const shownMode = pickerModes.find(mode => mode.id === shown);
    const roots: PickerNode[] = [];
    if (button) {
      roots.push(node("button", "mdc-button mat-mdc-button-base mat-mdc-tooltip-trigger input-area-switch mat-mdc-button mat-unthemed", {
        "data-test-id": "bard-mode-menu-button", "aria-label": "모드 선택 도구 열기, 현재 Fixture 모드 사용 중",
        "aria-disabled": "false", "aria-haspopup": "true", "aria-expanded": String(menu), "aria-controls": "ng-menu-a34718-1",
      }, [
        node("span", "mat-mdc-button-persistent-ripple mdc-button__ripple"),
        node("span", "mdc-button__label", {}, [
          node("div", "logo-pill-label-container input-area-switch-label ng-star-inserted", { "data-test-id": "logo-pill-label-container" }, [
            node("span", "gds-body-m picker-primary-text ng-star-inserted", {}, [shownMode ? "Fixture" : ""]),
            node("gem-icon", "dropdown-icon ng-star-inserted" + (menu ? " open" : ""), {}, [icon("keyboard_arrow_down")]),
          ]),
        ]),
      ], { kind: "button" }));
    }
    if (menu) {
      const modeItem = (mode: { id: string; label: string }) => node("gem-menu-item", (mode.id === shown ? "selected " : "") + "ng-star-inserted", {
        role: "menuitemradio", "data-mode-id": mode.id, "data-test-id": "bard-mode-option-" + mode.id, "data-active": "false",
        "aria-haspopup": "false", "aria-disabled": "false", "aria-checked": String(mode.id === shown),
      }, [itemContent(modeLabel(mode), "Fixture description", mode.id === shown)], { kind: "mode", id: mode.id });
      const levelItem = (label: string) => {
        const selected = thinking.selected[shown] === label;
        return node("gem-menu-item", (selected && !ariaLevels ? "selected " : "") + "ng-star-inserted", {
          role: "menuitemradio", "data-active": "false", "aria-haspopup": "false", "aria-disabled": "false", "aria-checked": String(selected),
        }, [itemContent(label, "Fixture description", selected && !ariaLevels)], { kind: "level", label });
      };
      const shownLevels = levels[shown];
      const submenuPane = node("div", "cdk-overlay-popover cdk-overlay-connected-position-bounding-box", {}, [
        node("div", "cdk-overlay-pane", { id: "cdk-overlay-0" }, [
          node("div", "submenu-container ng-star-inserted", {}, [
            node("gem-menu", "", { role: "menu", id: menuId, "aria-disabled": "false", "data-visible": "" }, (shownLevels ?? []).map(levelItem)),
          ]),
        ]),
      ]);
      submenuPane.hidden = !submenuShown;
      roots.push(node("div", "cdk-overlay-container", {}, [
        node("div", "cdk-overlay-pane", { id: "cdk-overlay-2" }, [
          node("div", "popover-menu", { "data-test-id": "bard-mode-desktop-gem-menu" }, [
            node("gem-menu", "ng-star-inserted", { role: "menu", id: "ng-menu-a34718-1", "aria-disabled": "false", "data-test-id": "gem-mode-menu", "data-visible": "" }, [
              ...menuItems.map(modeItem),
              ...(shownLevels ? [
                node("mat-divider", "mat-divider mat-divider-horizontal ng-star-inserted", { role: "separator", "aria-orientation": "horizontal" }),
                node("gem-menu-item", (submenuShown ? "active " : "") + "ng-star-inserted", {
                  value: "thinking_level", role: "menuitem", "data-active": String(submenuShown), "aria-haspopup": "true",
                  "aria-expanded": String(submenuShown), "aria-disabled": "false", "aria-controls": menuId,
                }, [itemContent("Thinking level", undefined, undefined, [icon("arrow_right")])], { kind: "row" }),
                submenuPane,
              ] : []),
            ]),
          ]),
        ]),
      ]));
    }
    return roots.flatMap(root => root.subtree);
  };
  // What a locator's selector finds, decided on the fully open picker for each
  // checked mode: the button, the level row, every listed mode, the checked
  // mode, one named mode, or the checked mode's levels. A selector that misses
  // the picker's structure finds none of them.
  type LocatorTarget = "button" | "row" | "modes" | "checked" | "levels" | { readonly option: string };
  const locatorTargets = new Map<string, LocatorTarget | undefined>();
  const locatorTarget = (selector: string): LocatorTarget | undefined => {
    if (locatorTargets.has(selector)) return locatorTargets.get(selector);
    const found = pickerModes.map(mode => ({
      mode, targets: pickerTree({ shown: mode.id, menu: true, submenu: true, button: true })
        .filter(node => node.matches(selector)).map(node => node.target),
    }));
    const all = found.flatMap(entry => entry.targets);
    let result: LocatorTarget | undefined;
    const kinds = new Set(all.map(target => target?.kind));
    if (all.length && kinds.size === 1 && !kinds.has(undefined)) {
      const [kind] = kinds;
      const ids = (targets: (PickerTarget | undefined)[]) => targets.map(target => target?.kind === "mode" ? target.id : undefined);
      if (kind === "button" || kind === "row") result = kind;
      else if (kind === "level") {
        if (found.every(({ mode, targets }) => targets.length === (levels[mode.id]?.length ?? 0))) result = "levels";
      } else if (found.every(({ targets }) => targets.length === menuItems.length)) result = "modes";
      else if (found.every(({ mode, targets }) => targets.length === 1 && ids(targets)[0] === mode.id)) result = "checked";
      else if (new Set(ids(all)).size === 1 && found.every(({ targets }) => targets.length === 1)) result = { option: ids(all)[0]! };
    }
    locatorTargets.set(selector, result);
    return result;
  };
  const closeMenu = () => { open = false; submenuOpen = false; };
  const browser = {
    URL,
    setTimeout, clearTimeout,
    Date: { now: () => now },
    request: { email, prompt: "fixture", allowResend, webModel, listModels, driverDeadline: 115_000 },
    console: { log: (line: string) => { if (line.startsWith("GEMINATION_")) trace.frames.push(line); } },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      const id = "tab-" + (trace.opened.length + 1);
      // Only the replacement's opening fails; a later tab opens.
      if (id === "tab-2" && replacementFails === "openTab" && !replacementOpenFailed) {
        replacementOpenFailed = true;
        throw new Error("replacement did not open");
      }
      const initialAnswer = answers[trace.opened.length];
      const answer = () => id === "tab-1" ? initialAnswer ?? lateFirstReply : initialAnswer;
      trace.opened.push(id);
      let sent = false;
      // Restoration acts in a tab that sent, or in a cleanup tab once its root document is bound.
      const restoring = () => sent || (documentOf() as Record<symbol, unknown>)[Symbol.for("gemination.rootRestoration")] !== undefined;
      let visibleAccount = id === "tab-2" && replacementFails === "second progress check" ? "other@example.org" : undefined;
      let visibleHref = url;
      let restoreOpens = 0;
      let levelListRead = false;
      let listedModesRead = false;
      const changePicker = (during: PickerChange["during"]) => {
        if (!restoring() || during !== pickerChange?.during) return;
        if (pickerChange.account) visibleAccount = pickerChange.account;
        if (pickerChange.href) visibleHref = pickerChange.href;
        if (pickerChange.mode) checked = pickerChange.mode;
        if (pickerChange.level) thinking.selected[checked] = pickerChange.level;
      };
      const accountLabel = () => "Google Account: Example (" +
        (visiblePage?.(id).email ?? visibleAccount ?? (sent && otherAccountAfterSend ? "other@example.org" : email)) + ")";
      const responseCount = () => {
        if (id === "tab-1" && trace.frames.includes("GEMINATION_RESEND/1") &&
            (replacementFails === "first progress check" || (replacementFails === "second progress check" && trace.opened.length === 2))) {
          throw new Error("stalled progress is unavailable");
        }
        return Number(sent && answer() !== undefined);
      };
      const chat = chatTurns();
      const send = () => {
        chat.ask("fixture");
        sent = true;
        trace.sends.push(checked);
        thinking.sent.push(thinking.selected[checked] ?? "");
        if (userChoice) checked = userChoice;
        if (userLevel) thinking.selected[checked] = userLevel;
      };
      const modeClick = (mode: string) => {
        if (!open || !menuItems.some(item => item.id === mode)) timedOut("click");
        trace.choices.push(mode);
        clickedIn.push(id);
        if (!sticky && mode !== extraItem?.id) checked = mode;
        closeMenu();
      };
      const levelClick = (label: string) => {
        thinking.choices.push(label);
        clickedIn.push(id);
        if (!stickyLevel) thinking.selected[checked] = label;
        if (levelClickCloses) closeMenu();
        if (restoring() && label === level) {
          if (afterLevelRestore?.mode) checked = afterLevelRestore.mode;
          if (afterLevelRestore?.account) visibleAccount = afterLevelRestore.account;
        }
      };
      const panel = new PickerNode("compact-periodic-picker", {});
      let panelVisible = false;
      const buttonClick = () => {
        trace.menuClicks++;
        if (trace.menuClicks === periodicAt) panelVisible = true;
        if (panelVisible) return;
        if (open) return closeMenu();
        open = true;
        if (restoring() && ++restoreOpens === 2) changePicker("mode reopen");
        if (!sent && trace.menuClicks === 2 && accountChangesBeforeChoice) visibleAccount = "other@example.org";
        onPickerOpen?.(id);
      };
      const rowClick = () => { thinking.opens++; submenuOpen = submenu; levelListRead = false; };
      const geometry = { isConnected: true, closest: () => null, getClientRects: () => [{ width: 24, height: 24 }] };
      // The picker's elements belong to this tab's current document.
      let documentOf = (): object => pickerDocument;
      // The picker as this tab renders it now. The same state renders the same
      // elements, so a node read in one call is the node another call finds.
      let rendering: { readonly document: object; readonly key: string; readonly nodes: PickerNode[] } | undefined;
      const rendered = (): PickerNode[] => {
        const key = JSON.stringify([checked, open, submenuOpen, picker, labelAfterFill, thinking.selected, levels, panelVisible]);
        const document = documentOf();
        if (rendering?.document === document && rendering.key === key) return rendering.nodes;
        const nodes = pickerTree({ shown: checked, menu: open, submenu: submenuOpen, button: picker });
        if (panelVisible) nodes.push(panel);
        for (const [index, node] of nodes.entries()) {
          node.left = index * 24;
          node.documentOf = () => document;
          const target = node.target;
          if (target?.kind === "button") node.onClick = buttonClick;
          if (target?.kind === "row") node.onClick = rowClick;
          if (target?.kind === "mode" && target.id === checked) node.onEscape = () => { onPickerEscape?.(); closeMenu(); };
          if (target?.kind === "mode") node.onClick = () => modeClick(target.id);
          if (target?.kind === "level") node.onClick = () => levelClick(target.label);
        }
        rendering = { document, key, nodes };
        return nodes;
      };
      const pickerDocument = {
        get defaultView(): { document: object; getComputedStyle(node: object): object } {
          return { document: pickerDocument, getComputedStyle: () => ({ display: "block", visibility: "visible" }) };
        },
        location: { get href() { return visiblePage?.(id).href ?? visibleHref; } },
        querySelector(selector: string): object | null {
          if (selector.startsWith("a.mavatar-footer-left")) return { getAttribute: accountLabel };
          return rendered().find(node => node.matches(selector)) ?? null;
        },
        querySelectorAll(selector: string): object[] {
          if (selector.startsWith("a.mavatar-footer-left")) return [{ getAttribute: accountLabel }];
          // Gemini shows its response after the user turn it sent.
          if ((selector.startsWith("model-response,") || selector.includes(", model-response,")) &&
              responseCount() && !chat.select("model-response", pickerDocument)!.length) {
            chat.answer(() => answer() ?? "");
          }
          const turns = chat.select(selector, pickerDocument);
          if (turns) return turns;
          if (selector.includes("send-button-container")) {
            if (onComposerReady?.(id) === false) return [];
            return [{ ...geometry, ownerDocument: pickerDocument, click: send }];
          }
          return rendered().filter(node => node.matches(selector));
        },
        elementFromPoint(x: number, y: number): PickerNode | null {
          return y >= 0 && y < 24 ? rendered().find(node => node.visible && x >= node.left && x < node.left + 24) ?? null : null;
        },
        getElementById(elementId: string): PickerNode | null {
          return rendered().find(node => node.id === elementId) ?? null;
        },
      };
      const locator = (selector: string) => {
        const found = () => rendered().filter(node => node.matches(selector));
        if (panelVisible && panel.matches(selector)) {
          return {
            press: (key: string) => {
              panelKeys.push(key);
              if (key === "Escape") panelVisible = false;
            },
            waitFor: ({ state }: { state: string }) => {
              if (state !== "hidden" || found().length) timedOut("waitFor");
            },
          };
        }
        const target = locatorTarget(selector);
        const evaluateFound = <T>(read: (node: unknown, argument?: unknown) => T, argument?: unknown) => {
          if (argument && typeof argument === "object" && "input" in argument) {
            if (target === "checked") beforeMenuInput?.(id, "Escape");
            else if (target === "button" || target === "row") beforeMenuInput?.(id, target);
          }
          const node = found()[0];
          if (!node) return timedOut("evaluate");
          // Aside serializes these callbacks into the locator's browser world.
          class KeyEvent { constructor(readonly type: string, init: KeyboardEventInit) { Object.assign(this, init); } }
          return new Script(`(${read.toString()})(node, argument)`).runInNewContext({ node, argument, KeyboardEvent: KeyEvent, Date: { now: () => now } }) as T;
        };
        if (target === "button") {
          return {
            evaluate: evaluateFound,
            click: ({ timeout }: { timeout: number }) => {
              menuAttempts.push(now);
              if (now < menuReadyAt) {
                now = Math.min(menuReadyAt, now + timeout);
                if (now < menuReadyAt) timedOut("click");
              }
              beforeMenuInput?.(id, "button");
              (found()[0] ?? timedOut("click")).click();
            },
          };
        }
        if (target === "checked") {
          return {
            isVisible: () => found().length > 0,
            waitFor: ({ state: wanted, timeout }: { state: string; timeout: number }) => {
              if (open === (wanted === "visible")) return;
              if (!open || (restoring() && !levelClickCloses)) now += timeout;
              timedOut("waitFor");
            },
            getAttribute: (name: string) => {
              const node = found()[0];
              if (!node) return timedOut("getAttribute");
              if (trace.fills.length && afterFill?.account) visibleAccount = afterFill.account;
              return node.getAttribute(name);
            },
            evaluate: <T>(read: (node: unknown, argument?: unknown) => T, argument?: unknown) => {
              if (trace.fills.length && afterFill?.account) visibleAccount = afterFill.account;
              const observed = evaluateFound(read, argument);
              if (listedModesRead) {
                listedModesRead = false;
                onCheckedModeRead?.();
              }
              return observed;
            },
            press: (key: string, { timeout }: { timeout: number }) => {
              beforeMenuInput?.(id, "Escape");
              if (found().length) onPickerEscape?.();
              if (!open || !found().length) {
                now += timeout;
                return timedOut("press");
              }
              if (key !== "Escape") throw new Error(`unexpected picker key ${key}`);
              closeMenu();
            },
          };
        }
        if (target === "modes") {
          return {
            count: () => found().length,
            nth: (i: number) => ({ evaluate: <T>(read: (node: unknown) => T) => {
              const node = found()[i];
              if (!node) return timedOut("evaluate");
              const result = read(node);
              if (i === menuItems.length - 1) {
                listedModesRead = true;
                changePicker("mode read");
                onModeRead?.();
              }
              return result;
            } }),
          };
        }
        if (target === "row") {
          return {
            evaluate: evaluateFound,
            count: () => found().length,
            getAttribute: (name: string) => found()[0]?.getAttribute(name) ?? timedOut("getAttribute"),
            click: () => {
              beforeMenuInput?.(id, "row");
              (found()[0] ?? timedOut("click")).click();
            },
          };
        }
        if (target === "levels") {
          // The submenu's levels are in the open menu, hidden until the row opens them.
          return {
            count: () => found().length,
            nth: (i: number) => ({
              isVisible: () => found()[i]?.visible ?? false,
              waitFor: ({ state: wanted }: { state: string }) => {
                if ((found()[i]?.visible ?? false) !== (wanted === "visible")) timedOut("waitFor");
              },
              evaluate: <T>(read: (node: unknown, argument?: unknown) => T, argument?: unknown) => {
                const node = found()[i];
                if (node?.target?.kind !== "level") return timedOut("evaluate");
                let observedOption = false;
                // Notes whether the read reached the item's document.
                const watched = new Proxy(node, { get(item, key) {
                  if (key === "ownerDocument") observedOption = true;
                  const value: unknown = Reflect.get(item, key, item);
                  return typeof value === "function" ? value.bind(item) : value;
                } });
                const result = read(watched, argument);
                if (observedOption && typeof argument !== "string") onLevelChecked?.(node.target.label);
                if (typeof argument === "string" && !levelListRead) {
                  levelListRead = true;
                  if (restoreOpens === 2) changePicker("reopened level read");
                  onLevelRead?.();
                }
                return result;
              },
              click: () => {
                const node = found()[i];
                if (node?.target?.kind !== "level" || !node.visible) return timedOut("click");
                levelClick(node.target.label);
              },
            }),
          };
        }
        if (typeof target === "object") {
          const option = target.option;
          return {
            evaluate: <T>(read: (node: unknown, argument?: unknown) => T, argument?: unknown) => {
              const node = found()[0];
              if (!node) return timedOut("evaluate");
              return read(node, argument);
            },
            click: () => modeClick(option),
            waitFor: ({ state: wanted }: { state: string }) => { if (wanted !== "hidden" || open) timedOut("waitFor"); },
          };
        }
        return {
          waitFor: ({ timeout }: { timeout: number }) => {
            if (trace.fills.length && selector.startsWith("a.mavatar-footer-left")) {
              delayPreparation("account visibility", timeout);
            }
            if (sent && answer() === undefined && selector.includes("response-footer")) {
              // The wait ends when its timeout passes, after anything that completes
              // sooner. A zero-delay task orders it after the page's pending work;
              // the fake clock then moves to the wait's own expiry.
              const ends = now + timeout;
              const { promise, reject } = Promise.withResolvers<never>();
              setTimeout(() => {
                now = Math.max(now, ends);
                reject(new Error(`locator.waitFor: Timeout ${timeout}ms exceeded.`));
              });
              return promise;
            }
          },
          count: () => selector.startsWith("model-response,") ? responseCount() : 0,
          getAttribute: (_name: string, options?: { timeout: number }) => {
            if (trace.fills.length && selector.startsWith("a.mavatar-footer-left")) {
              delayPreparation("account label", options?.timeout);
            }
            return accountLabel();
          },
        };
      };
      return {
        id, url: () => visibleHref, locator, pickerDocument, send, chat,
        // Places the picker's elements in another document, such as one that also shows the chat's turns.
        useDocument(current: () => object) { documentOf = current; },
        evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, pickerDocument.location.href, {
          ...options, input, document: pickerDocument, now: () => now, chat, address: () => pickerDocument.location.href, globals: { crypto },
        }),
        // As enteredComposer: this fake is also serialized into mock Aside
        // processes, so it cannot refer to module constants.
        getByRole: () => ({
          evaluate: (_read: unknown, spec?: { action?: string }) => spec?.action === "entered",
          waitFor: () => {},
          fill: (_value: string, options?: { timeout: number }) => {
            delayPreparation("fill", options?.timeout);
            if (fillError) throw new Error(fillError);
            trace.fills.push(open ? "menu open" : checked);
            if (afterFill) changeSelection(afterFill);
            if (id === "tab-2") {
              visibleHref = replacementHrefOnFill ?? visibleHref;
              visibleAccount = replacementAccountOnFill ?? visibleAccount;
            }
            onFill?.(id);
          },
        }),
        keyboard: { insertText: () => {} },
      };
    },
    closeTab: (tab: { id: string }) => {
      trace.closed.push(tab.id + " " + checked);
      if (closeFails && tab.id === "tab-1") throw new Error("the session already closed the tab");
      if (hangingCloses.has(tab.id)) return new Promise<void>(() => {});
    },
  };
  const state: PageState = browser;
  return { state, openTab: browser.openTab, trace, thinking, changeSelection, clickedIn, menuAttempts, panelKeys,
    elapsed: () => now, advance: (ms: number) => { now += ms; },
    startFirst: (answer: string) => { lateFirstReply = answer; },
    setPickerOpen(value: boolean, levelsVisible = false) { open = value; submenuOpen = value && levelsVisible; },
    // The tab's close never settles.
    hangClose(id: string) { hangingCloses.add(id); },
  };
}

const savedId = "fixture_saved-1";
const savedRoot = "https://gemini.google.com/u/1/app";
const oldCall = '{"nonce":"fixture-old","arguments":{"name":"original"}}';
const quotedReply = "> " + ["```", oldCall, "```"].join("\n> ");
const replyHash = (text: string) => createHash("sha256").update(text).digest("hex");

type HistoryFixture = {
  readonly hash?: string;
  readonly initialMode?: typeof quick;
  readonly savedMode?: typeof quick;
  readonly savedLevel?: string;
  readonly webModel?: { id: string; label: string; thinking?: string };
  readonly userChoice?: string;
  readonly fresh?: boolean;
  readonly reportedHref?: string;
  readonly picker?: boolean;
  readonly submenu?: boolean;
  readonly listModels?: boolean;
  readonly includeConversation?: boolean;
  readonly defaultModeId?: string;
  readonly expectedTurns?: number;
  readonly initialTurns?: number;
  readonly loadAfterMs?: number;
  readonly onCheckedModeRead?: () => void;
  readonly busyUntilMs?: number;
  readonly onPickerOpen?: (tab: string) => void;
  readonly onPickerEscape?: () => void;
  readonly beforeMenuInput?: (tab: string, action: "button" | "row" | "Escape") => void;
  readonly onSavedModeRead?: (view: HistoryState["view"]) => void;
  readonly onSavedLevelRead?: (view: HistoryState["view"]) => void;
  readonly failOpenedModeRead?: boolean;
  readonly answers?: readonly (string | undefined)[];
  readonly afterFill?: PickerSelectionChange;
  readonly userTurn?: (prompt: string) => FakeElement;
  readonly prompt?: string;
  // Aside 2.26.1208's fill: all but the last character, then the last one typed
  // at a caret this many characters short of the end, as Quill left it.
  readonly twoStepFill?: { readonly caretBack: number };
  // The composer's text when the chat opens, as a draft left from earlier work.
  readonly staleDraft?: string;
  // What one keyboard.insertText leaves in the composer, when the editor changes it.
  readonly insertedText?: (text: string) => string;
  // What Aside returns for the page's composer read right after entry, in
  // place of the page's own answer.
  readonly enteredRead?: () => unknown;
  // false: the document has no Navigation API.
  readonly navigation?: false;
  // Chat links the document shows, such as Gemini's saved-chat sidebar.
  readonly links?: readonly string[];
  // The document's <base href>, which its links resolve against.
  readonly base?: string;
  // The request's nonce, which a tool request's prompt carries.
  readonly turnNonce?: string;
};

type HistoryView = {
  href: string; email: string; prompt: string; attached: boolean; replaced: boolean; answered: boolean; sendEnabled: boolean;
  sendVisible: boolean; challenge: boolean; onNavigate?: (next: string, commit: () => void) => void;
  pickerCovered?: boolean;
  editorHidden?: boolean;
  formEditor?: boolean;
  foreignSendButton?: boolean;
  withoutComposerOwner?: boolean;
  editorReadOnly?: boolean;
  draftLineTags?: readonly string[];
};

type HistoryState = {
  readonly view: HistoryView;
  readonly transcript: FakeElement[];
};

// A tab's visible state. Assigning href is a same-document navigation, which
// the tab's Navigation API reports as it happens.
function historyView(fields: HistoryView): HistoryView {
  let address = fields.href;
  return {
    ...fields,
    get href() { return address; },
    set href(next: string) {
      if (next === address) return;
      const commit = () => { address = next; };
      if (this.onNavigate) this.onNavigate(next, commit);
      else commit();
    },
  };
}

function historyPage(options: HistoryFixture = {}) {
  const view = historyView({ href: savedRoot, email, prompt: options.staleDraft ?? "", attached: true, replaced: false, answered: true, sendEnabled: true, sendVisible: true, challenge: false });
  let nextDocumentAccount: string | undefined;
  let failOpenedRead = options.failOpenedModeRead;
  let afterSavedMode = options.onSavedModeRead;
  let afterSavedLevel = options.onSavedLevelRead;
  const tabs = new Map<string, HistoryState>();
  const page = pickerPage({ ...options, checkedMode: options.initialMode, visiblePage: tab => tabs.get(tab)?.view ?? view, onModeRead() {
    if (failOpenedRead && view.href !== savedRoot) {
      failOpenedRead = false;
      throw new Error("mode list disappeared");
    }
    if (view.href !== savedRoot && afterSavedMode) { afterSavedMode(view); afterSavedMode = undefined; }
  }, onLevelRead() {
    if (view.href !== savedRoot && afterSavedLevel) { afterSavedLevel(view); afterSavedLevel = undefined; }
  } });
  const state: PageState = { ...page.state, setTimeout, clearTimeout, request: {
    email, prompt: options.prompt ?? "fixture", allowResend: true, includeConversation: options.includeConversation ?? true,
    webModel: options.webModel, defaultModeId: options.defaultModeId, listModels: options.listModels, turnNonce: options.turnNonce,
    continuation: options.fresh ? undefined : { id: savedId, turns: options.expectedTurns ?? 1, replyHash: options.hash ?? replyHash(quotedReply) },
  } };
  const oldResponse = () => element("div", element("blockquote", codeBlock(oldCall)));
  // Each block keeps one response element. A user turn is its own element.
  // Its tab's observers see every turn a transcript gains, as a document
  // records added nodes.
  const responseNodes = new WeakMap<FakeElement, object>();
  const turnNode = (block: FakeElement) => {
    if (block.tag === "user-query") return block;
    let node = responseNodes.get(block);
    if (!node) {
      node = { nodeType: 1, matches: (selector: string) => selector === "model-response",
        querySelectorAll: (selector: string) => selector === "message-content .markdown" ? [block] : [] };
      responseNodes.set(block, node);
    }
    return node;
  };
  const responsesOf = (blocks: FakeElement[]) => blocks.filter(block => block.tag !== "user-query");
  const additions = new WeakMap<FakeElement[], Set<(node: object) => void>>();
  // The document of the tab that shows each transcript.
  const shownIn = new WeakMap<FakeElement[], () => object>();
  const observed = (blocks: FakeElement[]) => {
    const listeners = new Set<(node: object) => void>();
    // A block belongs to the document showing the transcript while the
    // transcript holds it.
    const mount = (block: FakeElement) => {
      block.holder = () => blocks.includes(block) ? shownIn.get(blocksWithObservers)?.() : undefined;
    };
    const blocksWithObservers = new Proxy(blocks, { set(target, key, value) {
      const added = typeof key === "string" && /^\d+$/.test(key) && !target.includes(value);
      Reflect.set(target, key, value);
      if (added && value instanceof FakeElement) mount(value);
      if (added) for (const listener of listeners) listener(turnNode(value));
      return true;
    } });
    blocks.forEach(mount);
    additions.set(blocksWithObservers, listeners);
    return blocksWithObservers;
  };
  const transcript = observed(Array.from({ length: options.initialTurns ?? (options.fresh ? 0 : 1) }, oldResponse));
  const reloads = new Map<string, () => void>();
  const navigations = new Map<string, () => FakeNavigation>();
  const first = { view, transcript };
  let mountAt = options.loadAfterMs;
  const historyWaits: number[] = [];
  let onProgress: (() => void) | undefined;
  // Each reply read runs the next of these first.
  const onReplies: (() => void)[] = [];
  // Each wait for a response that is missing runs these first, in order, as
  // Gemini rendering the conversation meanwhile, until the response is attached.
  const onResponseWaits: (() => void)[] = [];
  let afterProgress: (() => void) | undefined;
  let leaveOnSend: (() => void) | undefined;
  let beforeMount: (() => void) | undefined;
  // How the next address change navigates: a push unless set otherwise.
  let nextNavigationType: NavigationType = "push";
  state.openTab = (url: string) => {
    const tab = page.openTab(url);
    if (!options.fresh && url === savedRoot) return tab;
    const current: HistoryState = options.fresh && tabs.size > 0
      ? { view: historyView({ ...first.view, prompt: "" }), transcript: observed([]) }
      : first;
    const { view, transcript } = current;
    tabs.set(tab.id, current);
    // Each document has its own Navigation API.
    let navigation = fakeNavigation();
    const pageNavigation = () => options.navigation === false ? undefined : navigation;
    navigations.set(tab.id, () => navigation);
    view.onNavigate = (next, commit) => {
      const type = nextNavigationType;
      nextNavigationType = "push";
      navigation.go(next, commit, type);
    };
    view.href = url;
    if (!options.fresh) page.changeSelection({ mode: (options.savedMode ?? quick).id, thinking: options.savedLevel });
    const role = tab.getByRole();
    const send = () => {
      tab.send();
      if (leaveOnSend) {
        // The tab opens another chat before Gemini mounts the submitted turn here.
        leaveOnSend();
        leaveOnSend = undefined;
        return;
      }
      // The address can change within this chat before the turn mounts.
      beforeMount?.();
      beforeMount = undefined;
      transcript.push((options.userTurn ?? userTurn)(view.prompt));
      // Gemini can assign a fresh chat's ID in the same task that mounts the
      // turn it sent; the observer's callback runs after both.
      if (options.fresh && view.answered) view.href = savedRoot + "/" + savedId;
      if (view.answered) queueMicrotask(() => transcript.push(element("div", "new answer")));
    };
    const listeners = additions.get(transcript)!;
    // A document's MutationObserver: records reach the callback in a microtask after the mutation.
    class TurnObserver {
      records: { addedNodes: object[] }[] = [];
      constructor(readonly callback: (records: { addedNodes: object[] }[]) => void) {}
      listener = (node: object) => {
        if (!this.records.length) queueMicrotask(() => { if (this.records.length) this.callback(this.records.splice(0)); });
        this.records.push({ addedNodes: [node] });
      };
      observe() { listeners.add(this.listener); }
      takeRecords() { return this.records.splice(0); }
      disconnect() { listeners.delete(this.listener); this.records = []; }
    }
    const location = { get href() { return view.href; }, get pathname() { return new URL(view.href).pathname; } };
    const getComputedStyle = (node: { computedStyle?: () => object }) => node?.computedStyle?.() ?? { display: "block", visibility: "visible" };
    const composer = {};
    const otherComposer = {};
    const makeSendButton = (owner: object) => ({
      get ownerDocument(): object { return doc; },
      isConnected: true,
      closest: (selector: string) => !view.withoutComposerOwner && selector.includes("input-area-v2") ? owner : null,
      getClientRects: () => [{ width: view.sendVisible ? 24 : 0, height: 24 }],
      click: send,
    });
    const sendButton = makeSendButton(composer);
    const foreignButton = makeSendButton(otherComposer);
    const editorContainer = {
      contains: (node: object) => node === sendButton,
      querySelectorAll: (): object[] => [editor],
    };
    const makeDocument = () => ({
      get defaultView(): { document: object; getComputedStyle: typeof getComputedStyle } { return { document: doc, getComputedStyle }; },
      readyState: "complete",
      location,
      querySelector: (selector: string) => fakeDocument("Account (" + view.email + ")").querySelector(selector) ?? tab.pickerDocument.querySelector(selector),
      querySelectorAll(selector: string): object[] {
        if (selector.startsWith("a.mavatar-footer-left")) return [new FakeElement("a", { "aria-label": "Account (" + view.email + ")" }, [])];
        if (selector.includes('[aria-busy="true"]') && page.elapsed() < (options.busyUntilMs ?? 0)) {
          return [{ closest: () => null, getClientRects: () => [{ width: 12, height: 12 }] }];
        }
        if (selector === "a[href]") {
          // An anchor resolves against its document's base URL.
          const baseURI = options.base === undefined ? view.href : new URL(options.base, view.href).href;
          return (options.links ?? []).map(href => ({ baseURI, getAttribute: (name: string) => name === "href" ? href : null }));
        }
        if (selector.includes("recaptcha")) {
          return view.challenge ? [{ ownerDocument: doc, isConnected: true, closest: () => null, getClientRects: () => [{ width: 300, height: 400 }] }] : [];
        }
        selector = selector.replace(/, section\[data-test-id="(?:user-query|model-response)"\]/g, "");
        if (selector === "model-response") return responsesOf(transcript).map(turnNode);
        if (selector === "user-query") return transcript.filter(block => block.tag === "user-query");
        if (selector === "user-query, model-response") return transcript.map(turnNode);
        if (selector.includes("send-button-container")) {
          if (!view.sendEnabled && selector.includes(":enabled")) return [];
          return [view.foreignSendButton ? foreignButton : sendButton];
        }
        return tab.pickerDocument.querySelectorAll(selector);
      },
      getElementById: (elementId: string) => tab.pickerDocument.getElementById(elementId),
      elementFromPoint: (x: number, y: number) => view.pickerCovered ? null : tab.pickerDocument.elementFromPoint(x, y),
    });
    let doc = makeDocument();
    // The picker's elements belong to the same document as the turns, so they
    // see the binding the page stores there; a reloaded document has none.
    tab.useDocument(() => doc);
    shownIn.set(transcript, () => doc);
    // Quill stores one paragraph per line. Chromium renders two breaks between
    // paragraphs in the editor's innerText, plus a break for an empty paragraph.
    const makeEditor = () => ({
      ownerDocument: doc,
      get isContentEditable() { return !view.editorReadOnly; },
      get textContent() { return view.prompt; },
      parentElement: editorContainer,
      classList: { contains: (name: string) => name === "ql-editor" },
      closest(selector: string) {
        if (view.formEditor && selector === "form") return composer;
        if (!view.withoutComposerOwner && selector.includes("input-area-v2")) return composer;
        return view.editorHidden && selector.includes("aria-hidden") ? composer : null;
      },
      getClientRects: () => [{ width: 200, height: 40 }],
      get isConnected() { return view.attached; },
      get childNodes() {
        return view.prompt.split("\n").map((line, i) => ({
          nodeName: view.draftLineTags?.[i] ?? "P", nodeType: 1, textContent: line, innerText: line || "\n",
          childNodes: [line ? { nodeName: "#text", textContent: line } : { nodeName: "BR" }],
          querySelector: () => null,
        }));
      },
      get childElementCount() { return this.childNodes.length; },
      get innerText() { return this.childNodes.map(line => line.innerText).join("\n\n"); },
    });
    let editor = makeEditor();
    reloads.set(tab.id, () => { doc = makeDocument(); editor = makeEditor(); navigation = fakeNavigation(); });
    const evaluate = (read: (node: object, spec: object) => unknown, spec: object) => new Script(`(${read.toString()})(root, spec)`).runInNewContext({
      root: view.replaced ? { ...editor } : editor, spec, Date: { now: page.elapsed },
      document: doc, location, Node: { TEXT_NODE: 3 }, URL, Element: FakeElement,
      crypto, TextEncoder, getComputedStyle, MutationObserver: TurnObserver, navigation: pageNavigation(),
    });
    return { ...tab,
      url: () => options.reportedHref ?? view.href,
      evaluate<T>(read: (input: never) => T, input?: { action?: string }, evaluateOptions?: EvaluateOptions) {
        if (input?.action === "progress") { onProgress?.(); onProgress = undefined; }
        if (input?.action === "reply") onReplies.shift()?.();
        const snapshot = evaluateInPage(read, view.href, { ...evaluateOptions, input, now: page.elapsed, document: doc, address: () => view.href,
          globals: { Element: FakeElement, crypto, TextEncoder, MutationObserver: TurnObserver, navigation: pageNavigation() } });
        if (input?.action === "progress") { afterProgress?.(); afterProgress = undefined; }
        if (nextDocumentAccount) {
          view.email = nextDocumentAccount;
          nextDocumentAccount = undefined;
          doc = makeDocument();
          editor = makeEditor();
        }
        return snapshot;
      },
      locator(selector: string) {
        if (selector.startsWith("model-response,")) return {
          count: () => responsesOf(transcript).length,
          nth: (index: number) => ({
            waitFor: ({ timeout }: { timeout: number }) => {
              while (!responsesOf(transcript)[index] && onResponseWaits.length) onResponseWaits.shift()!();
              if (responsesOf(transcript)[index]) return;
              page.advance(timeout);
              throw new Error("timed out waiting for the response");
            },
            locator: () => ({ waitFor: ({ timeout }: { timeout: number }) => {
              historyWaits.push(timeout);
              if (responsesOf(transcript)[index]) return;
              if (mountAt !== undefined && mountAt - page.elapsed() <= timeout) {
                page.advance(mountAt - page.elapsed());
                while (responsesOf(transcript).length <= index) transcript.push(oldResponse());
                mountAt = undefined;
                return;
              }
              page.advance(timeout);
              throw new Error("timed out waiting for toolbar");
            } }),
          }),
        };
        return tab.locator(selector);
      },
      getByRole: () => ({ ...role,
        evaluate: (read: (node: object, spec: object) => unknown, spec: { action?: string }) =>
          spec.action === "entered" && options.enteredRead ? options.enteredRead() : evaluate(read, spec),
        fill(value: string) {
          const step = value ? options.twoStepFill : undefined;
          const typed = value.slice(0, -1);
          const caret = typed.length - (step?.caretBack ?? 0);
          view.prompt = step ? typed.slice(0, caret) + value.slice(-1) + typed.slice(caret) : value;
          role.fill(value);
          if (view.prompt !== value) throw new Error("Fill did not set the expected contenteditable value");
        },
      }),
      keyboard: { insertText(text: string) { view.prompt += options.insertedText?.(text) ?? text; } },
    };
  };
  return { ...page, state, transcript, view, tabs, historyWaits,
    duringProgress(action: () => void) { onProgress = action; },
    afterProgress(action: () => void) { afterProgress = action; },
    duringReply(action: () => void) { onReplies.push(action); },
    duringResponseWait(action: () => void) { onResponseWaits.push(action); },
    navigateAfterAccountCheck(account: string) { nextDocumentAccount = account; },
    // The tab loads another document, which carries none of the page's bindings.
    reloadDocument(id = "tab-1") { reloads.get(id)!(); },
    leaveOnSend(action: () => void) { leaveOnSend = action; },
    beforeMount(action: () => void) { beforeMount = action; },
    // The Navigation API of a tab's current document, where the page's own scripts listen too.
    navigationOf(id = "tab-1") { return navigations.get(id)!(); },
    navigateNextBy(type: NavigationType) { nextNavigationType = type; },
  };
}

test.each([true, false])("sends a multiline draft and emits only its new turn with the verified chat id (fresh %p)", async fresh => {
  const page = historyPage({ fresh, prompt: "First line\n\n  indented line\nLast line" });
  page.view.withoutComposerOwner = fresh;
  await runPage(page.state);
  const replies = page.trace.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 "));
  expect(replies.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)))).toEqual([
    { text: "new answer", conversation: { id: savedId, turns: fresh ? 1 : 2 } },
  ]);
  // A continuation puts back the mode the saved chat displaced.
  expect(page.trace.frames.slice(replies.length)).toEqual(fresh ? [] : [restoredFrame(primary, null)]);
  expect(page.trace.sends).toEqual([fresh ? primary.id : quick.id]);
  expect(page.trace.closed.at(-1)).toBe((fresh ? "tab-1 " : "tab-2 ") + primary.id);
});

// Aside 2.26.1208's fill typed the last character where Quill had left the
// caret, short of the end. The request that failed had 24,574 characters on
// 373 lines; a draft left in the composer must not survive either.
const shortMultiline = 'First line\n\n  indented line\n```tool_call\n{"nonce": "gm-1"}\n```\nLast line.';
test.each([
  { shape: "a short multiline prompt", prompt: shortMultiline, caretBack: 20 },
  { shape: "a 24,574-character, 373-line prompt", prompt: longPrompt("Last line."), caretBack: 368 },
  { shape: "a multiline prompt over an earlier draft", prompt: shortMultiline, caretBack: 20, staleDraft: "An earlier draft.\n\nIt has two lines." },
].flatMap(entry => [true, false].map(fresh => ({ ...entry, fresh }))))(
  "enters $shape whole when Aside's fill would type its last character short of the end (fresh $fresh)",
  async ({ prompt, caretBack, staleDraft, fresh }) => {
    const page = historyPage({ fresh, prompt, staleDraft, twoStepFill: { caretBack } });
    await runPage(page.state);
    const replies = page.trace.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 "));
    expect(replies.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)))).toEqual([
      { text: "new answer", conversation: { id: savedId, turns: fresh ? 1 : 2 } },
    ]);
    expect({ draft: page.view.prompt, sends: page.trace.sends }).toEqual({ draft: prompt, sends: [fresh ? primary.id : quick.id] });
  },
);

test.each([true, false])("a restored form draft survives a new request without a send (bound %s)", async bound => {
  const page = historyPage({ fresh: true, includeConversation: bound, staleDraft: "unfinished question" });
  page.view.formEditor = true;
  await pageScript.runInNewContext(page.state);
  await expect(page.state.gemination!.prepare()).rejects.toThrow("conversation_mismatch");
  expect({ draft: page.view.prompt, sends: page.trace.sends }).toEqual({ draft: "unfinished question", sends: [] });
});

// One text input reads nothing back, as Aside's fill did. An unbound request
// has no other draft check before Send, and a bound one stops at the step that
// entered the text.
test.each([
  { request: "an unbound fresh request", options: { fresh: true, includeConversation: false } },
  { request: "a bound fresh request", options: { fresh: true } },
  { request: "a continuation", options: { fresh: false } },
].flatMap(entry => [
  { ...entry, change: "an added space", insertedText: (text: string) => text.replace("\n", " \n") },
  { ...entry, change: "a misplaced last character", insertedText: (text: string) => text.slice(0, 4) + text.slice(-1) + text.slice(4, -1) },
]))("stops at fill_prompt without sending when the composer takes $change for $request", async ({ options, insertedText }) => {
  const page = historyPage({ ...options, prompt: "First line\n\nLast line.", insertedText });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await expect(api.prepare()).rejects.toThrow("The composer does not hold the entered prompt");
  expect({ step: api.step, sends: page.trace.sends }).toEqual({ step: "fill_prompt", sends: [] });
});

test("sends an unbound request's multiline prompt once the composer holds it", async () => {
  const page = historyPage({ fresh: true, includeConversation: false, prompt: shortMultiline });
  await runPage(page.state);
  expect({ draft: page.view.prompt, sends: page.trace.sends }).toEqual({ draft: shortMultiline, sends: [primary.id] });
});

// The composer check is a page read like the others: Aside's script refusal
// and its timeouts keep their reasons, and only a true answer passes.
test.each([
  { failure: "Aside refuses page scripts", enteredRead: () => Promise.reject(new Error(scriptRefusals["2.26.1208"])), reason: "aside_scripts_blocked" },
  { failure: "Aside's read times out", enteredRead: () => Promise.reject(new Error("Timeout 5000ms exceeded.")), reason: "browser_timeout" },
  { failure: "the read answers something other than true", enteredRead: () => ({ href: savedRoot }), reason: "The composer does not hold the entered prompt" },
].flatMap(entry => [true, false].map(bound => ({ ...entry, bound }))))("stops at fill_prompt with $reason when $failure (bound $bound)", async ({ enteredRead, reason, bound }) => {
  const page = historyPage({ fresh: true, includeConversation: bound, enteredRead });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await expect(api.prepare()).rejects.toThrow(reason);
  expect({ step: api.step, sends: page.trace.sends }).toEqual({ step: "fill_prompt", sends: [] });
});

test.each([
  { options: { includeConversation: true }, nextAccount: email, error: "conversation_mismatch" },
  { options: { includeConversation: false, defaultModeId: quick.id }, nextAccount: "second@example.org", error: "account_mismatch" },
])("refuses fresh dispatch if the editor document reloads after the final account check %p", async ({ options, nextAccount, error }) => {
  const page = historyPage({ fresh: true, ...options });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  page.navigateAfterAccountCheck(nextAccount);
  await expect(api.submit(false)).rejects.toThrow(error);
  expect(page.trace.sends).toEqual([]);
  expect(page.trace.frames).toEqual([]);
  expect(page.trace.opened).toEqual(["tab-1"]);
});

test.each([
  { when: "before the readiness check", ready: false, edited: "First line\n  indented line" },
  { when: "after the readiness check", ready: true, edited: "First line\n\n indented line" },
])("refuses whitespace edited in the prepared draft $when", async ({ ready, edited }) => {
  const page = historyPage({ fresh: true, prompt: "First line\n\n  indented line" });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  if (ready) await expect(api.submit(false)).resolves.toBe(false);
  page.view.prompt = edited;
  await expect(api.submit(false)).rejects.toThrow("conversation_mismatch");
  expect(page.trace.sends).toEqual([]);
});

test.each([
  { scenario: "the prepared editor is hidden", change: { editorHidden: true } },
  { scenario: "the only Send button belongs to another composer", change: { foreignSendButton: true } },
  { scenario: "the only ungrouped Send moves to another editor", change: { withoutComposerOwner: true, foreignSendButton: true } },
  { scenario: "a quote visually replaces a blank line", change: { prompt: "A\nB", draftLineTags: ["P", "BLOCKQUOTE"] } },
  { scenario: "a read-only quote visually replaces a blank line", change: { prompt: "A\nB", draftLineTags: ["P", "BLOCKQUOTE"], editorReadOnly: true } },
  { scenario: "an unknown block visually replaces a blank line", change: { prompt: "A\nB", draftLineTags: ["P", "OL"] } },
])("refuses the final click when $scenario", async ({ change }) => {
  const page = historyPage({ fresh: true, prompt: "A\n\nB" });
  page.view.withoutComposerOwner = "withoutComposerOwner" in change;
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  expect(await api.submit(false)).toBe(false);
  Object.assign(page.view, change);
  await expect(api.submit(false)).rejects.toThrow("conversation_mismatch");
  expect(page.trace.sends).toEqual([]);
});

test.each([
  { scenario: "the fresh editor enables Send", fresh: true },
  { scenario: "the saved editor enables Send", fresh: false },
  { scenario: "the draft changes before Send enables", fresh: true, error: "conversation_mismatch", draft: "changed" },
  { scenario: "the account changes before Send enables", fresh: false, error: "account_mismatch", account: "second@example.org" },
  { scenario: "a shared cooldown starts before Send enables", fresh: true, error: "google_sorry_cooldown", cooldown: true },
  { scenario: "the enabled control never appears", fresh: false, error: "browser_timeout", expires: true },
])("waits for the actionable control and rechecks its document when $scenario", async ({ fresh, draft, account, cooldown, expires, error }) => {
  const page = historyPage({ fresh });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  if (fresh) page.view.sendEnabled = false;
  else page.view.sendVisible = false;
  if (expires) page.advance(109_900);
  await expect(api.submit(false)).resolves.toBe(false);
  expect(page.trace.frames).toEqual(["GEMINATION_WAIT_FOR_SEND/1"]);
  expect(page.trace.sends).toEqual([]);
  page.advance(200);
  page.view.sendEnabled = !expires;
  page.view.sendVisible = !expires;
  if (draft) page.view.prompt = draft;
  if (account) page.view.email = account;
  if (error) await expect(api.submit(Boolean(cooldown))).rejects.toThrow(error);
  else {
    // The host rereads the cooldown after the last wait, then the page sends.
    await expect(api.submit(false)).resolves.toBe(false);
    expect(page.trace.frames).toEqual(["GEMINATION_WAIT_FOR_SEND/1", "GEMINATION_RECHECK_COOLDOWN/1"]);
    await expect(api.submit(false)).resolves.toBe(true);
  }
  expect(page.trace.fills).toHaveLength(1);
  expect(page.trace.opened).toHaveLength(fresh ? 1 : 2);
  expect(page.trace.sends).toEqual(error ? [] : [fresh ? primary.id : quick.id]);
});

test.each(["mode", "thinking level", "unchanged", "cooldown"] as const)("rechecks the requested picker after Send becomes ready: %s", async scenario => {
  const page = historyPage({ fresh: true, webModel: { ...quick, thinking: "High" } });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  page.view.sendEnabled = false;
  expect(await api.submit(false)).toBe(false);
  if (scenario === "mode") page.changeSelection({ mode: carbon.id });
  if (scenario === "thinking level") page.changeSelection({ thinking: "Low" });
  page.view.sendEnabled = true;
  expect(await api.submit(false)).toBe(false);
  expect(page.trace.frames).toEqual(["GEMINATION_WAIT_FOR_SEND/1", "GEMINATION_RECHECK_COOLDOWN/1"]);
  expect(page.trace.sends).toEqual([]);
  if (scenario === "cooldown") {
    await expect(api.submit(true)).rejects.toThrow("google_sorry_cooldown");
    expect(page.trace.sends).toEqual([]);
  } else {
    expect(await api.submit(false)).toBe(true);
    expect(page.trace.sends).toEqual([quick.id]);
    expect(page.thinking.sent).toEqual(["High"]);
    await api.finish();
  }
});

test.each(["one send", "fourth change before sending", "fourth change before replacing"] as const)("bounds picker reselection across the request: %s", async scenario => {
  const page = historyPage({ fresh: true, initialMode: quick, webModel: { ...quick, thinking: "High" },
    answers: scenario === "fourth change before replacing" ? [undefined] : undefined });
  page.view.answered = scenario !== "fourth change before replacing";
  page.changeSelection({ thinking: "High" });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();

  for (const change of [{ mode: carbon.id }, { thinking: "Medium" }, { mode: primary.id }]) {
    page.changeSelection(change);
    await expect(api.submit(false)).resolves.toBe(false);
    expect(page.trace.sends).toEqual([]);
  }

  if (scenario === "fourth change before sending") {
    page.changeSelection({ thinking: "Low" });
    await expect(api.submit(false)).rejects.toThrow("web_model_mismatch");
    expect(page.trace.sends).toEqual([]);
    expect(page.thinking.choices).toEqual(["High"]);
  } else {
    await expect(api.submit(false)).resolves.toBe(true);
    await api.finish();
    if (scenario === "fourth change before replacing") {
      expect(page.trace.frames.at(-1)).toBe("GEMINATION_RESEND/1");
      page.changeSelection({ mode: carbon.id });
      await expect(api.prepare()).rejects.toThrow("web_model_mismatch");
      expect(page.trace.choices).toEqual([quick.id, quick.id]);
    } else expect(page.thinking.choices).toEqual(["High", "Medium"]);
    expect(page.trace.sends).toEqual([quick.id]);
    expect(page.thinking.sent).toEqual(["High"]);
  }
  if (scenario !== "fourth change before replacing") expect(page.trace.choices).toEqual([quick.id, quick.id, primary.id]);
  expect(page.trace.fills).toEqual([quick.id]);
});

test("refuses a renamed mode at dispatch after the host rechecks the cooldown", async () => {
  const page = historyPage({ fresh: true, initialMode: quick, webModel: quick });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  expect(await api.submit(false)).toBe(false);
  expect(page.trace.frames).toEqual(["GEMINATION_RECHECK_COOLDOWN/1"]);

  page.changeSelection({ label: "Quick Pro" });
  await expect(api.submit(false)).rejects.toThrow("web_model_mismatch");
  expect(page.trace.sends).toEqual([]);
  expect(page.trace.choices).toEqual([]);
});

type FixtureTab = {
  evaluate(read: unknown, input?: unknown, options?: EvaluateOptions): unknown;
  navigate?(url: string): Promise<void> | void;
  getByRole(...args: unknown[]): { evaluate(read: unknown, spec: unknown): unknown };
  locator(selector: string): unknown;
};

test.each([
  { scenario: "selecting the requested mode", afterFill: undefined, choices: [quick.id] },
  { scenario: "reselecting a mode changed during the fill", afterFill: { mode: carbon.id }, choices: [quick.id, quick.id] },
])("restores a fresh chat's preference only in the chat it changed after $scenario", async ({ afterFill, choices }) => {
  const page = historyPage({ fresh: true, webModel: quick, afterFill });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  expect(await api.prepare()).toBe(true);
  // Before anything is sent, the tab opens another chat on this account.
  page.view.href = savedRoot + "/another-chat";
  await api.cancel();
  expect({ choices: page.trace.choices, sends: page.trace.sends, closed: page.trace.closed })
    .toEqual({ choices: [...choices], sends: [], closed: ["tab-1 " + quick.id] });
});

test("rereads the shared cooldown after the account read of a bound send", async () => {
  const page = historyPage({ fresh: true });
  let prepared = false;
  let cooldown = false;
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  page.state.openTab = (url: string) => {
    const tab = openTab(url);
    return { ...tab, evaluate(read: unknown, input?: unknown, options?: EvaluateOptions) {
      // Another gateway records a cooldown while the page reads the account.
      if (prepared && typeof input === "string") cooldown = true;
      return tab.evaluate(read, input, options);
    } };
  };
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  expect(await api.prepare()).toBe(true);
  prepared = true;
  // The host reads the shared cooldown before each call, as the driver does.
  const dispatch = async () => {
    for (let call = 0; call < 4; call++) if (await api.submit(cooldown)) return "sent";
    return "deferred";
  };
  await expect(dispatch()).rejects.toThrow("google_sorry_cooldown");
  expect(page.trace.sends).toEqual([]);
});

test("returns an authorized send to the host when the bound editor is unavailable", async () => {
  const page = historyPage({ fresh: true, initialMode: quick, webModel: quick });
  const editorWait = Promise.withResolvers<void>();
  const release = Promise.withResolvers<never>();
  release.promise.catch(() => {});
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  page.state.openTab = (url: string) => {
    const tab = openTab(url);
    return { ...tab, getByRole(...args: unknown[]) {
      const role = tab.getByRole(...args);
      // A locator waits until the textbox resolves again.
      return { ...role, evaluate(read: unknown, spec: unknown) {
        if (page.view.attached) return role.evaluate(read, spec);
        editorWait.resolve();
        return release.promise;
      } };
    } };
  };
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  expect(await api.prepare()).toBe(true);
  expect(await api.submit(false)).toBe(false);
  expect(page.trace.frames).toEqual(["GEMINATION_RECHECK_COOLDOWN/1"]);

  page.view.attached = false;
  const authorized = api.submit(false);
  const outcome = await Promise.race([authorized, editorWait.promise.then(() => "waited for the editor")]);
  release.reject(new Error("locator.evaluate: Target closed"));
  await Promise.allSettled([authorized]);
  expect(outcome).toBe(false);
  expect(page.trace.frames).toEqual(["GEMINATION_RECHECK_COOLDOWN/1", "GEMINATION_WAIT_FOR_SEND/1"]);
  expect(page.trace.sends).toEqual([]);

  page.view.attached = true;
  expect(await dispatchPrepared(page.state)).toBe(true);
  expect(page.trace.sends).toEqual([quick.id]);
});

test.each([true, false])("stops every send when the Gemini document shows a challenge before dispatch (bound editor %p)", async includeConversation => {
  const page = historyPage({ fresh: true, includeConversation });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  expect(await api.prepare()).toBe(true);
  page.view.challenge = true;
  await expect(dispatchPrepared(page.state)).rejects.toThrow(/^google_sorry$/);
  expect(api.googleSorry).toBe(true);
  expect(page.trace.sends).toEqual([]);
  expect(page.trace.closed).toEqual(["tab-1 " + primary.id]);
});

test.each([false, true])("checks both tabs before recovering a first reply during delayed picker failure (account changed %p)", async changedAccount => {
  let checkingReplacement = false;
  const page = historyPage({
    fresh: true, webModel: quick, initialMode: quick, answers: [undefined],
    onPickerOpen(tab) {
      if (tab !== "tab-2" || !checkingReplacement) return;
      checkingReplacement = false;
      page.view.href = savedRoot + "/first-chat";
      page.transcript.push(element("div", "original reply"));
      page.startFirst("original reply");
      page.changeSelection({ mode: carbon.id });
      if (changedAccount) page.tabs.get(tab)!.view.email = "second@example.org";
    },
  });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await submitPage(page.state);
  await api.finish();
  expect(page.trace.frames).toEqual(["GEMINATION_RESEND/1"]);
  expect(await api.prepare()).toBe(true);
  const replacement = page.tabs.get("tab-2")!;
  replacement.view.sendEnabled = false;
  expect(await api.submit(false)).toBe(false);
  replacement.view.sendEnabled = true;
  checkingReplacement = true;
  if (changedAccount) {
    await expect(api.submit(false)).rejects.toThrow("account_mismatch");
    expect(page.trace.frames).toEqual(["GEMINATION_RESEND/1", "GEMINATION_WAIT_FOR_SEND/1"]);
  } else {
    expect(await api.submit(false)).toBe(false);
    await api.finish();
    const reply = JSON.parse(page.trace.frames.at(-1)!.slice("GEMINATION_REPLY/1 ".length));
    expect(reply.text).toBe("original reply");
    expect(reply.conversation).toEqual({ id: "first-chat", turns: 1 });
  }
  expect(replacement.transcript).toEqual([]);
  expect(page.trace.sends).toEqual([quick.id]);
});

test.each(["ready control", "picker read"] as const)("reports timeout if the delayed %s reaches the deadline", async stage => {
  let expireInPicker = false;
  const page = historyPage({
    fresh: true, webModel: quick,
    onPickerOpen() {
      if (!expireInPicker) return;
      expireInPicker = false;
      page.advance(1);
    },
  });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  page.view.sendEnabled = false;
  expect(await api.submit(false)).toBe(false);
  page.advance(109_999 - page.elapsed());
  if (stage === "ready control") {
    Object.defineProperty(page.view, "sendEnabled", { get() { page.advance(1); return true; } });
  } else {
    page.view.sendEnabled = true;
    expireInPicker = true;
  }
  await expect(api.submit(false)).rejects.toThrow("browser_timeout");
  expect(page.trace.frames).toEqual(["GEMINATION_WAIT_FOR_SEND/1", restoredFrame(primary, null)]);
  expect(page.trace.sends).toEqual([]);
  expect(page.trace.closed).toEqual(["tab-1 " + primary.id]);
});

test.each([false, true])("reuses the user's already open picker for verification before reopening it for dispatch (level menu open %p)", async levelOpen => {
  const page = historyPage({ fresh: true, webModel: { ...quick, thinking: "High" } });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  page.view.sendEnabled = false;
  expect(await api.submit(false)).toBe(false);
  // Two seconds before the reply deadline. A fresh chat that names a model
  // reserves 15 s for putting the account's choice back, so it ends at 99 s.
  page.advance(97_000 - page.elapsed());
  page.setPickerOpen(true, levelOpen);
  page.view.sendEnabled = true;
  const clicks = page.trace.menuClicks;
  const levelOpens = page.thinking.opens;
  expect(await api.submit(false)).toBe(false);
  expect(page.trace.menuClicks).toBe(clicks + 1);
  expect(page.thinking.opens).toBe(levelOpens + Number(!levelOpen) + 1);
  expect(await api.submit(false)).toBe(true);
  await api.finish();
  expect(page.trace.sends).toEqual([quick.id]);
  expect(page.thinking.selected[quick.id]).toBe("Low");
  expect(page.trace.closed).toEqual(["tab-2 " + primary.id, "tab-1 " + primary.id]);
});

test.each(["before the visibility wait", "during Escape"] as const)("preserves account restoration when the delayed picker closes %s", async stage => {
  let delayedCheck = false;
  let closeOnEscape = false;
  const page = historyPage({
    fresh: true, webModel: { ...quick, thinking: "High" },
    onPickerOpen() {
      if (!delayedCheck) return;
      delayedCheck = false;
      if (stage === "before the visibility wait") page.setPickerOpen(false);
      else {
        page.advance(1_999);
        closeOnEscape = true;
      }
    },
    onPickerEscape() {
      if (!closeOnEscape) return;
      closeOnEscape = false;
      page.setPickerOpen(false);
    },
  });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  page.view.sendEnabled = false;
  expect(await api.submit(false)).toBe(false);
  // Two seconds before a fresh named-model chat's 99 s reply deadline.
  page.advance(97_000 - page.elapsed());
  page.view.sendEnabled = true;
  delayedCheck = true;
  await expect(api.submit(false)).rejects.toThrow("browser_timeout");
  expect(page.elapsed()).toBeLessThan(114_000);
  expect(page.trace.sends).toEqual([]);
  expect(page.thinking.selected[quick.id]).toBe("Low");
  expect(page.trace.closed).toEqual(["tab-1 " + primary.id]);
});

// A complete reread of the same chat may use the request's reselection budget.
test.each([
  { stage: "after the checked row", change: "mode", reselected: true },
  { stage: "during Escape", change: "level", reselected: true },
  { stage: "after the checked row", change: "account", error: "account_mismatch" },
  { stage: "during Escape", change: "chat", error: "conversation_mismatch" },
  { stage: "during Escape", change: "neither" },
  { stage: "during Escape", change: "persistent dismissal", error: "web_model_mismatch" },
])("revalidates the picker closed $stage when the change is $change", async ({ stage, change, error, reselected }) => {
  let dismissals = 0;
  let remaining = 0;
  function userClosesMenu(at: string) {
    if (remaining === 0 || at !== stage) return;
    remaining--;
    dismissals++;
    if (change === "mode") page.changeSelection({ mode: carbon.id });
    if (change === "level") page.changeSelection({ thinking: "Low" });
    if (change === "account") page.view.email = "second@example.org";
    if (change === "chat") page.view.href = savedRoot + "/other";
    page.setPickerOpen(false);
  }
  const page = historyPage({
    fresh: true, webModel: { ...quick, thinking: "High" },
    onCheckedModeRead: () => userClosesMenu("after the checked row"),
    onPickerEscape: () => userClosesMenu("during Escape"),
  });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  page.view.sendEnabled = false;
  expect(await api.submit(false)).toBe(false);
  page.view.sendEnabled = true;
  remaining = change === "persistent dismissal" ? 2 : 1;
  const clicks = page.trace.menuClicks;
  if (error) {
    await expect(api.submit(false)).rejects.toThrow(error);
    expect(page.trace.sends).toEqual([]);
  } else {
    expect(await api.submit(false)).toBe(false);
    if (!reselected) expect(page.trace.menuClicks - clicks).toBe(3);
    expect(await api.submit(false)).toBe(true);
    await api.finish();
    expect({ sends: page.trace.sends, sent: page.thinking.sent }).toEqual({ sends: [quick.id], sent: ["High"] });
  }
  expect(dismissals).toBe(change === "persistent dismissal" ? 2 : 1);
});

test.each([true, false])("keeps the user's chosen restoration baseline after an external dismissal (fresh %p)", async fresh => {
  let changeOnClose = true;
  const page = historyPage({
    fresh, initialMode: primary, savedMode: quick, webModel: quick,
    onPickerEscape() {
      if (!changeOnClose || (!fresh && page.view.href === savedRoot)) return;
      changeOnClose = false;
      page.changeSelection({ mode: carbon.id });
      page.setPickerOpen(false);
    },
  });
  await runPage(page.state);
  expect(page.trace.sends).toEqual([quick.id]);
  expect(page.trace.closed.at(-1)).toBe((fresh ? "tab-1 " : "tab-2 ") + carbon.id);
});

// A fresh chat that sent puts the account's choice back only in a cleanup tab
// at the chat root, whatever the request's own tab shows by then.
test.each(["unchanged", "other chat", "other account"] as const)("puts the account's choice back at the chat root when the request's tab with a lagging handle shows %s", async change => {
  let dismissOnCleanup = false;
  const page = historyPage({
    fresh: true, reportedHref: savedRoot, webModel: { ...quick, thinking: "High" },
    onCheckedModeRead() {
      if (!dismissOnCleanup) return;
      dismissOnCleanup = false;
      if (change === "other chat") page.view.href = savedRoot + "/different-chat";
      if (change === "other account") page.view.email = "second@example.org";
      page.setPickerOpen(false);
    },
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  expect(page.view.href).toBe(savedRoot + "/" + savedId);
  const clicksBeforeReply = page.clickedIn.length;
  dismissOnCleanup = true;
  await page.state.gemination!.finish();
  expect(dismissOnCleanup).toBe(false);
  expect(page.trace.frames.slice(1)).toEqual([restoredFrame(primary, null)]);
  const reply = JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length));
  expect(reply.conversation).toEqual({ id: savedId, turns: 1 });
  expect(page.trace.sends).toEqual([quick.id]);
  expect(page.thinking.selected[quick.id]).toBe("Low");
  expect({ opened: page.trace.opened, closed: page.trace.closed, restoringClicks: page.clickedIn.slice(clicksBeforeReply) })
    .toEqual({ opened: ["tab-1", "tab-2"], closed: ["tab-2 " + primary.id, "tab-1 " + primary.id], restoringClicks: ["tab-2", "tab-2"] });
});

test.each([
  { stage: "mode list", suffix: "#section", thinking: false, includeConversation: true },
  { stage: "mode list", suffix: "?view=chat", thinking: true, includeConversation: false },
  { stage: "level list", suffix: "#section", thinking: true, includeConversation: true },
  { stage: "interrupted read", suffix: "?view=chat#section", thinking: true, includeConversation: true },
])("puts a fresh chat's preferences back at the chat root when the chat gains $suffix during the $stage", async ({ stage, suffix, thinking, includeConversation }) => {
  let changed = false;
  function decorate(at: string) {
    if (changed || at !== stage || page.view.href !== savedRoot + "/" + savedId) return;
    changed = true;
    page.view.href += suffix;
    if (stage === "interrupted read") page.setPickerOpen(false);
  }
  const page = historyPage({
    fresh: true, reportedHref: savedRoot, includeConversation,
    webModel: thinking ? { ...quick, thinking: "High" } : quick,
    onSavedModeRead: () => decorate("mode list"),
    onSavedLevelRead: () => decorate("level list"),
    onCheckedModeRead: () => decorate("interrupted read"),
  });
  await runPage(page.state);
  expect(changed).toBe(true);
  expect(page.view.href).toBe(savedRoot + "/" + savedId + suffix);
  expect(page.trace.sends).toEqual([quick.id]);
  expect(page.trace.closed).toEqual(["tab-2 " + primary.id, "tab-1 " + primary.id]);
  expect(page.thinking.choices).toEqual(thinking ? ["High", "Low"] : []);
  expect(page.trace.frames.slice(1)).toEqual([restoredFrame(primary, null)]);
  const reply = JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length));
  expect(reply.conversation).toEqual(includeConversation ? { id: savedId, turns: 1 } : undefined);
});

// The cleanup tab binds its first root document. A navigation of that
// document, even one that returns to the root, a reload or another account
// found at the preference action stops restoration before any click, and
// nothing is reported.
test.each(["query and fragment", "a departure and return", "another chat", "another account", "another origin", "a reload"] as const)("puts nothing back when the cleanup tab's root document changes at the preference action: %s", async change => {
  let openings = 0;
  const page = historyPage({
    fresh: true, reportedHref: savedRoot, webModel: { ...quick, thinking: "High" },
    onPickerOpen(tab) {
      if (tab !== "tab-2" || ++openings !== 2) return;
      const cleanup = page.tabs.get("tab-2")!.view;
      if (change === "query and fragment") cleanup.href += "?view=chat#section";
      if (change === "a departure and return") {
        cleanup.href = savedRoot + "/another-chat";
        cleanup.href = savedRoot;
      }
      if (change === "another chat") cleanup.href = savedRoot + "/different-chat";
      if (change === "another account") cleanup.email = "second@example.org";
      if (change === "another origin") cleanup.href = "https://example.org/u/1/app";
      if (change === "a reload") page.reloadDocument("tab-2");
    },
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  const clicksBeforeReply = page.clickedIn.length;
  await page.state.gemination!.finish();
  expect(openings).toBeGreaterThanOrEqual(2);
  expect(page.trace.sends).toEqual([quick.id]);
  expect(page.trace.frames.slice(1)).toEqual([]);
  expect(page.clickedIn.slice(clicksBeforeReply)).toEqual([]);
  expect(page.trace.closed).toEqual(["tab-2 " + quick.id, "tab-1 " + quick.id]);
  expect(page.thinking.selected[quick.id]).toBe("High");
});

test.each([
  { action: "button", change: "reload" },
  { action: "row", change: "navigate" },
  { action: "Escape", change: "reload" },
  { action: "button", change: "switch of account" },
  { action: "row", change: "switch of account" },
  { action: "Escape", change: "switch of account" },
  { action: "button", change: "covering overlay" },
] as const)("delivers no $action input after a $change of the cleanup document", async ({ action, change }) => {
  let escapes = 0;
  let before: number[] | undefined;
  const page = historyPage({
    fresh: true, webModel: { ...quick, thinking: "High" },
    onPickerEscape() { escapes++; },
    beforeMenuInput(tab, input) {
      if (tab !== "tab-2" || input !== action || before) return;
      before = [page.trace.menuClicks, page.thinking.opens, escapes];
      if (change === "reload") page.reloadDocument(tab);
      else if (change === "switch of account") page.tabs.get(tab)!.view.email = "second@example.org";
      else if (change === "covering overlay") page.tabs.get(tab)!.view.pickerCovered = true;
      else page.tabs.get(tab)!.view.href += "#changed";
    },
  });
  await runPage(page.state);
  expect(before).toEqual([page.trace.menuClicks, page.thinking.opens, escapes]);
  expect(page.clickedIn).toEqual(["tab-1", "tab-1"]);
  expect(page.trace.frames.map(frame => frame.split(" ", 1)[0])).toEqual(["GEMINATION_REPLY/1"]);
});

// The cleanup tab binds the root document that one read checks for the exact
// root address, this account and no challenge. A reload right after that read
// leaves a document without the token, and a query or fragment the address
// gains before it is not the exact root, so nothing is put back in either case.
test.each(["a reload after the read", "a query and fragment before the read"] as const)("puts nothing back when the cleanup tab's root document changes around its binding read: %s", async change => {
  const page = historyPage({ fresh: true, webModel: quick });
  let changed = false;
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  page.state.openTab = (url: string) => {
    const tab = openTab(url);
    if (page.trace.opened.length !== 2) return tab;
    const cleanup = page.tabs.get("tab-2")!.view;
    return { ...tab,
      // The account link shows while the address gains a query and fragment.
      locator(selector: string) {
        const located = tab.locator(selector) as { waitFor(options: object): unknown };
        if (change !== "a query and fragment before the read" || changed || !selector.startsWith("a.mavatar-footer-left")) return located;
        return { ...located, waitFor(options: object) {
          changed = true;
          cleanup.href += "?view=chat#section";
          return located.waitFor(options);
        } };
      },
      // The tab loads another root document right after the first read of its document.
      evaluate(read: unknown, input?: unknown, options?: EvaluateOptions) {
        const result = tab.evaluate(read, input, options);
        if (change === "a reload after the read" && !changed) {
          changed = true;
          page.reloadDocument("tab-2");
        }
        return result;
      },
    };
  };
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ changed, frames: page.trace.frames.map(frame => frame.split(" ", 1)[0]), clickedIn: page.clickedIn, closed: page.trace.closed })
    .toEqual({ changed: true, frames: ["GEMINATION_REPLY/1"], clickedIn: ["tab-1"], closed: ["tab-2 " + quick.id, "tab-1 " + quick.id] });
});

test.each(["?view=chat", "#section"])("requires the exact saved-chat address before dispatch if the picker gains %s", async suffix => {
  const page = historyPage({ onSavedModeRead(view) { view.href += suffix; } });
  await pageScript.runInNewContext(page.state);
  await expect(page.state.gemination!.prepare()).rejects.toThrow("conversation_mismatch");
  expect(page.trace.fills).toEqual([]);
  expect(page.trace.sends).toEqual([]);
});

test.each([
  { tab: "tab-1", elapsed: 109_000, error: "browser_timeout" },
  { tab: "tab-2", elapsed: 109_000, error: "browser_timeout" },
  { tab: "tab-2", elapsed: 0, error: "locator.waitFor" },
])("classifies a saved-chat picker retry timeout on $tab with $elapsed ms elapsed", async ({ tab, elapsed, error }) => {
  let firstDismissed = false;
  let retryDismissed = false;
  const page = historyPage({
    onCheckedModeRead() {
      if (firstDismissed || page.trace.opened.at(-1) !== tab) return;
      firstDismissed = true;
      page.advance(elapsed - page.elapsed());
      page.setPickerOpen(false);
    },
    onPickerOpen(id) {
      if (id !== tab || !firstDismissed || retryDismissed) return;
      retryDismissed = true;
      page.setPickerOpen(false);
    },
  });
  await pageScript.runInNewContext(page.state);
  await expect(page.state.gemination!.prepare()).rejects.toThrow(error);
  expect(retryDismissed).toBe(true);
  expect(page.elapsed()).toBe(elapsed === 0 ? 5_000 : 110_000);
  expect(page.trace.fills).toEqual([]);
  expect(page.trace.sends).toEqual([]);
});

test("preserves the reply margin when the delayed replacement picker exhausts its send deadline", async () => {
  let expireInPicker = false;
  const page = historyPage({
    fresh: true, webModel: quick, answers: [undefined],
    onPickerOpen(tab) {
      if (tab !== "tab-2" || !expireInPicker) return;
      expireInPicker = false;
      page.advance(1);
    },
  });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await submitPage(page.state);
  await api.finish();
  expect(await api.prepare()).toBe(true);
  const replacement = page.tabs.get("tab-2")!;
  replacement.view.sendEnabled = false;
  expect(await api.submit(false)).toBe(false);
  // A replacement sends only up to 30 s before the reply deadline: 69 s for a
  // fresh chat that names a model.
  page.advance(68_999 - page.elapsed());
  replacement.view.sendEnabled = true;
  expireInPicker = true;
  await expect(api.submit(false)).rejects.toThrow("browser_timeout");
  expect(page.elapsed()).toBe(69_000);
  expect(page.trace.sends).toEqual([quick.id]);
  expect(page.trace.closed).toEqual(["tab-3 " + primary.id, "tab-2 " + primary.id, "tab-1 " + primary.id]);
});

test.each([false, true])("checks the original account before authorizing a stalled fresh resend (account changed %p)", async changed => {
  const page = historyPage({ fresh: true, answers: [undefined] });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  if (changed) page.view.email = "second@example.org";
  const api = page.state.gemination!;
  if (changed) await expect(api.finish()).rejects.toThrow("account_mismatch");
  else await api.finish();
  expect(page.trace.frames).toEqual(changed ? [] : ["GEMINATION_RESEND/1"]);
  expect(page.trace.sends).toEqual([primary.id]);
  await api.cancel();
});

test.each([
  { href: savedRoot + "/" + savedId },
  { href: savedRoot + "/" + savedId + "?view=chat", withoutReceipt: true },
  { href: savedRoot + "/" + savedId + "#section", withoutReceipt: true },
  { href: savedRoot + "/folder/other", error: "account_mismatch" },
  { href: "https://example.org/u/1/app/other", error: "account_mismatch" },
  { href: savedRoot + "/" + savedId, account: "other@example.org", error: "account_mismatch" },
])("checks the DOM location when the first chat ID appears during the progress check %p", async ({ href, account, error, withoutReceipt }) => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.duringProgress(() => {
    page.view.href = href;
    if (account) page.view.email = account;
    page.transcript.push(element("div", "late answer"));
  });
  const finish = page.state.gemination!.finish(true);
  if (error) {
    await expect(finish).rejects.toThrow(error);
    expect(page.trace.frames).toEqual([]);
  } else {
    await finish;
    const reply = JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length));
    expect(reply.text).toBe("late answer");
    expect(reply.conversation).toEqual(withoutReceipt ? undefined : { id: savedId, turns: 1 });
  }
  expect(page.trace.sends).toHaveLength(1);
});

test.each(["progress", "after progress", "final reply"] as const)("refuses another chat ID during %s on the same account", async stage => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.view.href = savedRoot + "/first-chat";
  const changeChat = () => {
    page.view.href = savedRoot + "/second-chat";
    page.transcript.splice(0, page.transcript.length, element("div", "another chat response"));
  };
  if (stage === "progress") page.duringProgress(changeChat);
  else if (stage === "after progress") page.afterProgress(changeChat);
  else page.duringReply(changeChat);
  await expect(page.state.gemination!.finish(true)).rejects.toThrow("conversation_mismatch");
  expect(page.trace.sends).toHaveLength(1);
  expect(page.trace.frames).toEqual([]);
});

test.each<{
  readonly scenario: string;
  readonly started: boolean;
  readonly move: string;
  readonly prompt: string;
  readonly links?: readonly string[];
}>([
  { scenario: "after Gemini starts the submitted response", started: true, move: "same document", prompt: "another prompt" },
  { scenario: "after Gemini starts the submitted response", started: true, move: "new document", prompt: "another prompt" },
  { scenario: "before Gemini adds the submitted response", started: false, move: "same document", prompt: "another prompt" },
  { scenario: "from the sidebar with the same prompt after Gemini shows the submitted turn", started: false, move: "same document", prompt: "fixture", links: [savedRoot + "/another-chat"] },
])("refuses another chat's first ID and reply when the fresh tab opens it $scenario ($move)", async ({ started, move, prompt, links }) => {
  const page = historyPage({ fresh: true, links });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  expect(page.view.href).toBe(savedRoot);
  // The tab still reports the root when another one-turn chat opens.
  if (started) page.transcript.push(element("div", "submitted answer"));
  if (move === "new document") page.reloadDocument();
  page.view.href = savedRoot + "/another-chat";
  page.transcript.splice(0, page.transcript.length, userTurn(prompt), element("div", "another chat response"));
  await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  expect(page.trace.sends).toHaveLength(1);
  expect(page.trace.frames).toEqual([]);
});

test.each(Object.entries(scriptRefusals).flatMap(([build, refusal]) => [
  { build, refusal, challenge: false, reason: "aside_scripts_blocked" },
  { build, refusal, challenge: true, reason: "google_sorry" },
]))("closes an unverifiable new turn without filling or repeating the denied script: $reason (Aside $build)", async ({ refusal, challenge, reason }) => {
  let denials = 0;
  let fills = 0;
  let closed = 0;
  const deny = () => { denials++; throw new Error(refusal); };
  const state: PageState = {
    URL, request: { email, prompt: "fixture", includeConversation: true, allowResend: true },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => ({
      url: () => url, evaluate: deny,
      getByRole: () => ({ waitFor() {}, evaluate: deny, fill() { fills++; } }),
      locator: (selector: string) => ({
        waitFor() {}, getAttribute: () => `Google Account: Example (${email})`,
        count: () => Number(challenge && selector.includes("#captcha-form")),
        nth: () => ({ isVisible: () => challenge }),
      }),
    }),
    closeTab: () => { closed++; },
  };
  await expect(runPage(state)).rejects.toThrow(new RegExp(`^${reason}$`));
  expect({ denials, fills, closed }).toEqual({ denials: 1, fills: 0, closed: 1 });
});

test.each(Object.entries(scriptRefusals))("reports an Aside %s script refusal without sending an unverified tool reply or retrying", async (_build, refusal) => {
  const page = historyPage({ fresh: true });
  page.duringReply(() => { throw new Error(refusal); });
  await expect(runPage(page.state)).rejects.toThrow(/^aside_scripts_blocked$/);
  expect(page.trace.sends).toHaveLength(1);
  expect(page.trace.frames).toEqual([]);
  expect(page.trace.closed).toHaveLength(1);
});

// Gemini renders a fresh chat's conversation again as it assigns the chat's ID.
// Once the original turn leaves the document, the chat stays on its newly
// assigned path with only this turn, the prompt (including any tool nonce)
// matches exactly, and no later turn exists, both plain and tool turns follow
// the re-rendered turn in that same chat.
const toolNonce = "gm-" + "0123456789abcdef".repeat(2);
const toolPrompt = `Run the tool.\n{"nonce": "${toolNonce}"}`;
const replies = (page: { trace: { frames: string[] } }) =>
  page.trace.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 ")).map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)));

test.each([
  { scenario: "after its answer streamed at the chat root", started: true },
  { scenario: "before its answer started", started: false },
])("reads a plain request's reply when Gemini renders its turn again in the chat it assigns $scenario", async ({ started }) => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  if (started) page.transcript.push(element("div", "new answer"));
  page.view.href = savedRoot + "/" + savedId;
  page.transcript.splice(0, page.transcript.length, userTurn("fixture"), element("div", "new answer"));
  const api = page.state.gemination;
  if (!api) throw new Error("page program missing");
  await api.finish();
  expect({ replies: replies(page), sends: page.trace.sends.length, mismatch: api.mismatch })
    .toEqual({ replies: [{ text: "new answer", conversation: { id: savedId, turns: 1 } }], sends: 1, mismatch: undefined });
});

test.each([
  { scenario: "shows different prompt text", href: savedRoot + "/" + savedId, turns: () => [userTurn("other fixture"), element("div", "new answer")], check: "turn_text_differs" },
  { scenario: "follows an earlier turn", href: savedRoot + "/" + savedId, turns: () => [userTurn("earlier"), element("div", "earlier answer"), userTurn("fixture"), element("div", "new answer")], check: "turn_replaced" },
  { scenario: "is followed by another question", href: savedRoot + "/" + savedId, turns: () => [userTurn("fixture"), element("div", "new answer"), userTurn("next question")], check: "turn_replaced" },
  { scenario: "appears before Gemini assigns a chat ID", href: savedRoot, turns: () => [userTurn("fixture"), element("div", "new answer")], check: "turn_replaced" },
])("refuses a plain request's turn rendered again when it $scenario", async ({ href, turns, check }) => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.transcript.push(element("div", "new answer"));
  page.view.href = href;
  page.transcript.splice(0, page.transcript.length, ...turns());
  const api = page.state.gemination;
  if (!api) throw new Error("page program missing");
  await expect(api.finish()).rejects.toThrow("conversation_mismatch");
  expect({ frames: page.trace.frames, sends: page.trace.sends.length, mismatch: api.mismatch })
    .toEqual({ frames: [], sends: 1, mismatch: { step: "read_reply", check } });
});

test.each([
  { scenario: "after its answer streamed at the chat root", started: true },
  { scenario: "before its answer started", started: false },
])("reads a fresh tool request's reply when Gemini renders its turn again in the chat it assigns $scenario", async ({ started }) => {
  const page = historyPage({ fresh: true, prompt: toolPrompt, turnNonce: toolNonce });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  if (started) page.transcript.push(element("div", "new answer"));
  page.view.href = savedRoot + "/" + savedId;
  page.transcript.splice(0, page.transcript.length, userTurn(toolPrompt), element("div", "new answer"));
  await page.state.gemination!.finish();
  expect({ replies: replies(page), sends: page.trace.sends.length, mismatch: page.state.gemination!.mismatch })
    .toEqual({ replies: [{ text: "new answer", conversation: { id: savedId, turns: 1 } }], sends: 1, mismatch: undefined });
});

// The nonce admits only this turn rendered again: in the chat path Gemini
// assigned, as the only turn, displaying the prompt, with nothing after it.
test.each([
  { scenario: "shows another nonce", href: savedRoot + "/" + savedId, turns: () => [userTurn(toolPrompt.replace(toolNonce, "gm-" + "f".repeat(32))), element("div", "new answer")], check: "turn_text_differs" },
  { scenario: "follows an earlier turn", href: savedRoot + "/" + savedId, turns: () => [userTurn("earlier"), element("div", "earlier answer"), userTurn(toolPrompt), element("div", "new answer")], check: "turn_replaced" },
  { scenario: "is followed by another question", href: savedRoot + "/" + savedId, turns: () => [userTurn(toolPrompt), element("div", "new answer"), userTurn("next question")], check: "turn_replaced" },
  { scenario: "appears before Gemini assigns a chat ID", href: savedRoot, turns: () => [userTurn(toolPrompt), element("div", "new answer")], check: "turn_replaced" },
])("refuses a tool request's turn rendered again when it $scenario", async ({ href, turns, check }) => {
  const page = historyPage({ fresh: true, prompt: toolPrompt, turnNonce: toolNonce });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.transcript.push(element("div", "new answer"));
  page.view.href = href;
  page.transcript.splice(0, page.transcript.length, ...turns());
  await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  expect({ frames: page.trace.frames, sends: page.trace.sends.length, mismatch: page.state.gemination!.mismatch })
    .toEqual({ frames: [], sends: 1, mismatch: { step: "read_reply", check } });
});

// A read between the two renderings finds no response. The page waits for it
// to be attached again with its turn and reads again, within the reply
// deadline and without another send.
test("re-reads a fresh tool request's reply while Gemini renders its conversation again", async () => {
  const page = historyPage({ fresh: true, prompt: toolPrompt, turnNonce: toolNonce });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.transcript.push(element("div", "new answer"));
  page.view.href = savedRoot + "/" + savedId;
  page.duringReply(() => { page.transcript.splice(0); });
  page.duringResponseWait(() => { page.transcript.push(userTurn(toolPrompt), element("div", "new answer")); });
  await page.state.gemination!.finish();
  expect({ replies: replies(page), sends: page.trace.sends.length })
    .toEqual({ replies: [{ text: "new answer", conversation: { id: savedId, turns: 1 } }], sends: 1 });
});

test("ends a reply read that never finds the whole turn again without another send", async () => {
  const page = historyPage({ fresh: true, prompt: toolPrompt, turnNonce: toolNonce });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.transcript.push(element("div", "new answer"));
  page.view.href = savedRoot + "/" + savedId;
  page.duringReply(() => { page.transcript.splice(0); });
  await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  expect({ frames: page.trace.frames, sends: page.trace.sends.length, mismatch: page.state.gemination!.mismatch })
    .toEqual({ frames: [], sends: 1, mismatch: { step: "read_reply", check: "turn_not_settled" } });
});

test.each(["another prompt", "fixture report", "fixture"])("reads a plain request's reply only after its own user turn when a chat for %p opens first", async prompt => {
  const output: string[] = [];
  const chat = chatTurns();
  const root = "https://gemini.google.com/u/1/app";
  let href = root;
  let sent = false;
  const label = "Google Account: Example (" + email + ")";
  const state: PageState = {
    URL,
    request: { email, prompt: "fixture" },
    console: { log: (line: string) => output.push(line) },
    googleAccounts: { list: () => [{ email, accountId: 1 }] },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: () => ({
      url: () => href,
      evaluate: <T>(read: (input: never) => T, input?: unknown, options?: EvaluateOptions) => evaluateInPage(read, href, { ...options, input, chat, address: () => href, send: () => {
        sent = true;
        // Before Gemini mounts the submitted turn, the tab opens another chat
        // on this account, whose turns mount first; the submitted turn never
        // mounts in this document.
        chat.navigation.go(root + "/another-chat", () => { href = root + "/another-chat"; });
        chat.nodes.splice(0);
        chat.ask(prompt);
        chat.answer(() => "another chat response");
        return false;
      } }),
      locator: (selector: string) => ({
        waitFor: () => {},
        count: () => Number(sent && selector.startsWith("model-response,")),
        getAttribute: () => label,
      }),
      getByRole: () => ({ ...enteredComposer, waitFor: () => {}, fill: () => {} }),
      keyboard: { insertText: () => {} },
    }),
    closeTab: () => {},
  };
  await expect(runPage(state)).rejects.toThrow("conversation_mismatch");
  expect({ sent, output }).toEqual({ sent: true, output: [] });
});

// Gemini's screen-reader label and edit control are not part of the prompt it
// shows. Both runs hold the same answer; only the submitted turn differs.
test.each<{ shown: string; observed: string | string[] }>([
  { shown: "fixture", observed: ["labelled answer"] },
  { shown: "fixture report", observed: "conversation_mismatch" },
])("reads the reply after a labelled user turn with an edit control only when it shows $shown as the prompt", async ({ shown, observed }) => {
  const page = historyPage({ fresh: true, userTurn: () => labelledTurn(shown) });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.view.href = savedRoot + "/" + savedId;
  page.transcript.push(element("div", "labelled answer"));
  expect(await page.state.gemination!.finish().then(
    () => page.trace.frames.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)).text),
    (error: Error) => error.message,
  )).toEqual(observed);
});

test("reads a fresh chat's reply when Gemini assigns its ID in the task that mounts the submitted turn", async () => {
  const page = historyPage({ fresh: true });
  await runPage(page.state);
  expect({ href: page.view.href, sends: page.trace.sends.length, frames: page.trace.frames.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)).text) })
    .toEqual({ href: savedRoot + "/" + savedId, sends: 1, frames: ["new answer"] });
});

test.each(["?view=chat", "#section"])("reads a fresh chat's reply when the root gains %s before the submitted turn mounts", async suffix => {
  const page = historyPage({ fresh: true });
  page.beforeMount(() => { page.view.href = savedRoot + suffix; });
  await runPage(page.state);
  expect(page.trace.frames.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)).text)).toEqual(["new answer"]);
});

test("fails closed when the document has no Navigation API to bind the submitted turn", async () => {
  const page = historyPage({ fresh: true, navigation: false });
  await expect(runPage(page.state)).rejects.toThrow("conversation_mismatch");
  expect({ sends: page.trace.sends.length, frames: page.trace.frames }).toEqual({ sends: 1, frames: [] });
});

test("refuses a reply after the identical prompt of another chat that mounts before the submitted turn", async () => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  page.leaveOnSend(() => {
    page.view.href = savedRoot + "/another-chat";
    page.transcript.push(userTurn("fixture"), element("div", "another chat response"));
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  expect(page.trace.sends).toHaveLength(1);
  expect(page.trace.frames).toEqual([]);
});

// The page's own handlers render the chat it navigates to once the address
// has changed; the turn is decided before the navigation commits.
test("refuses another chat's identical turn that the page's own navigation handler mounts after the address changes", async () => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  page.leaveOnSend(() => { page.view.href = savedRoot + "/another-chat"; });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  expect(await api.prepare()).toBe(true);
  // Registered before Send, so it runs before any listener Send adds.
  page.navigationOf().addEventListener("currententrychange", () => {
    if (page.view.href === savedRoot + "/another-chat") page.transcript.push(userTurn("fixture"), element("div", "another chat response"));
  });
  await dispatchPrepared(page.state);
  await expect(api.finish()).rejects.toThrow("conversation_mismatch");
  expect({ sends: page.trace.sends.length, frames: page.trace.frames }).toEqual({ sends: 1, frames: [] });
});

test("refuses the reply and its chat receipt when the tab leaves the new chat for another one still showing its transcript", async () => {
  // The tab handle keeps reporting the root, so the host learns chat IDs only from the document.
  const page = historyPage({ fresh: true, reportedHref: savedRoot });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  expect(page.view.href).toBe(savedRoot + "/" + savedId);
  page.view.href = savedRoot + "/another-chat";
  await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  expect(page.trace.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 "))).toEqual([]);
});

// A fresh chat whose turn and answer mounted at the root, before Gemini gave it
// an ID, is followed to the chat the tab opens next while that transcript is
// still displayed. The reply is this request's answer; a continuation from its
// receipt is refused before any fill or send unless that chat's own history
// has the same number of answers and a last answer with the same text.
test.each([
  { scenario: "its last answer differs", initialTurns: 1 },
  { scenario: "it has another number of answers", initialTurns: 2 },
])("refuses a continuation from the receipt a fresh chat took from the chat it moved to before its ID when $scenario", async ({ initialTurns }) => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.transcript.push(element("div", "new answer"));
  // The tab opens the other chat (savedId) while this transcript is still displayed.
  page.view.href = savedRoot + "/" + savedId;
  await page.state.gemination!.finish();
  const reply = JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length));
  expect(reply).toEqual({ text: "new answer", conversation: { id: savedId, turns: 1 } });

  // That chat's own history is displayed once it loads.
  const next = historyPage({ hash: replyHash(reply.text), expectedTurns: reply.conversation.turns, initialTurns });
  await expect(runPage(next.state)).rejects.toThrow("conversation_mismatch");
  expect({ fills: next.trace.fills, sends: next.trace.sends, frames: next.trace.frames.filter(frame => frame.startsWith("GEMINATION_REPLY/1 ")) })
    .toEqual({ fills: [], sends: [], frames: [] });
});

// The first navigation after Send is taken as Gemini assigning the new chat's
// ID only when an ID assignment could produce it. Here the tab opens chat B,
// whose single turn has the same prompt; the renderer reuses this request's
// user-turn element and shows B's answer beside it.
test.each<{ route: string; links: string[]; base?: string; type: NavigationType }>([
  { route: "a push to a chat the sidebar linked at Send", links: [savedRoot + "/chat-b"], type: "push" },
  { route: "a history traversal to an unlinked chat", links: [], type: "traverse" },
  { route: "a push to a chat the sidebar links relative to the document's <base href>", links: ["u/1/app/chat-b"], base: "/", type: "push" },
  { route: "a push to a chat the sidebar links with a trailing slash", links: [savedRoot + "/chat-b/"], type: "push" },
  { route: "a push to a chat the sidebar links percent-encoded", links: [savedRoot + "/chat%2Db"], type: "push" },
])("refuses another chat's answer beside this request's reused turn after $route", async ({ links, base, type }) => {
  const page = historyPage({ fresh: true, links, base });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.navigateNextBy(type);
  page.view.href = savedRoot + "/chat-b";
  page.transcript.push(element("div", "answer from chat B"));
  await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  expect({ fills: page.trace.fills.length, sends: page.trace.sends.length, frames: page.trace.frames })
    .toEqual({ fills: 1, sends: 1, frames: [] });
});

// Control: a genuine ID assignment names a chat no link pointed to at Send.
test.each(["push", "replace"] as const)("reads the reply when Gemini assigns the new chat's ID by %s while the sidebar links other chats", async type => {
  const page = historyPage({ fresh: true, base: "/", links: [savedRoot + "/chat-b/", "u/1/app/chat-c", "/app/chat%2Dd", "https://myaccount.google.com/"] });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  expect(await api.prepare()).toBe(true);
  page.navigateNextBy(type);
  await dispatchPrepared(page.state);
  await api.finish();
  expect(page.trace.frames.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length))))
    .toEqual([{ text: "new answer", conversation: { id: savedId, turns: 1 } }]);
});

// After Send, restoration never clicks in the request's tab: a chat the user
// opens there before the new chat's ID keeps its picker, and the account's
// choice goes back in a cleanup tab at the chat root once the request ends.
test("puts the account's choice back at the chat root, not in a linked chat the user opens before the new chat's ID", async () => {
  const page = historyPage({ fresh: true, webModel: quick, links: [savedRoot + "/chat-b"] });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  expect({ choices: page.trace.choices, clickedIn: page.clickedIn }).toEqual({ choices: [quick.id], clickedIn: ["tab-1"] });
  page.view.href = savedRoot + "/chat-b";
  page.transcript.push(element("div", "answer from chat B"));
  await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  expect({ choices: page.trace.choices, clickedIn: page.clickedIn, frames: page.trace.frames, closed: page.trace.closed }).toEqual({
    choices: [quick.id, primary.id], clickedIn: ["tab-1", "tab-2"], frames: [restoredFrame(primary, null)],
    closed: ["tab-2 " + primary.id, "tab-1 " + primary.id],
  });
});

// A cancelled request opens no cleanup tab, so nothing is put back, at a chat
// root the user loads after the tab reported the new chat's ID or anywhere else.
test("puts nothing back at a chat root the user loads after the tab reported the new chat's ID", async () => {
  const page = historyPage({ fresh: true, webModel: quick });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  // Gemini assigned the new chat's ID as it sent; the tab reported it right after Send.
  expect({ href: page.view.href, choices: page.trace.choices }).toEqual({ href: savedRoot + "/" + savedId, choices: [quick.id] });
  // Before any document read, the user loads the chat root in a new document; the client disconnects.
  page.reloadDocument();
  page.view.href = savedRoot;
  await page.state.gemination!.cancel();
  expect({ choices: page.trace.choices, frames: page.trace.frames, opened: page.trace.opened, closed: page.trace.closed })
    .toEqual({ choices: [quick.id], frames: [], opened: ["tab-1"], closed: ["tab-1 " + quick.id] });
});

// A send whose result is lost or cancelled may have clicked Send. Its chat
// can still be at the root, or the user can reload that exact root, so the
// request's tab gets no restoring click: a lost result puts the account's
// choice back in a cleanup tab, and a cancellation opens none.
test.each(["the send's result is lost", "the client cancels before the send's result"] as const)("leaves the request's tab untouched after a Send that may have clicked when %s", async scenario => {
  const page = historyPage({ fresh: true, webModel: quick });
  page.view.answered = false;
  const clicked = Promise.withResolvers<void>();
  const result = Promise.withResolvers<never>();
  result.promise.catch(() => {});
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  page.state.openTab = (url: string) => {
    const tab = openTab(url);
    if (page.trace.opened.length !== 1) return tab;
    return { ...tab, evaluate(read: unknown, input?: { action?: string }, options?: EvaluateOptions) {
      const observed = tab.evaluate(read, input, options);
      if (input?.action !== "send" || !page.trace.sends.length) return observed;
      // Send was clicked; the page never receives the call's result.
      clicked.resolve();
      return result.promise;
    } };
  };
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  expect(await api.prepare()).toBe(true);
  const sending = dispatchPrepared(page.state);
  await clicked.promise;
  // The user reloads the chat root, which still shows this account and Quick.
  page.reloadDocument();
  if (scenario === "the send's result is lost") {
    result.reject(new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation"));
    await expect(sending).rejects.toThrow("Execution context was destroyed");
  } else {
    const cancelled = api.cancel();
    result.reject(new Error("page.evaluate: Target closed"));
    await Promise.allSettled([sending, cancelled]);
  }
  expect({ sends: page.trace.sends, clickedIn: page.clickedIn, frames: page.trace.frames, closed: page.trace.closed })
    .toEqual(scenario === "the send's result is lost"
      ? { sends: [quick.id], clickedIn: ["tab-1", "tab-2"], frames: [restoredFrame(primary, null)], closed: ["tab-2 " + primary.id, "tab-1 " + primary.id] }
      : { sends: [quick.id], clickedIn: ["tab-1"], frames: [], closed: ["tab-1 " + quick.id] });
});

// A chat whose own turn replaced the request's never gets a restoring click.
// A rejected reply puts the account's choice back at the chat root; a
// cancellation opens no cleanup tab and puts nothing back.
test.each([
  { stage: "the reply is read", restored: true },
  { stage: "the client cancels before any reply read", restored: false },
])("leaves the picker of an unlinked chat that replaced the request's turn untouched when $stage", async ({ stage, restored }) => {
  const page = historyPage({ fresh: true, webModel: quick });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  // The user opens chat B before Gemini assigns the new chat's ID; Gemini then shows B's own turn and answer.
  page.view.href = savedRoot + "/chat-b";
  page.transcript.splice(0, page.transcript.length, userTurn("another prompt"), element("div", "answer from chat B"));
  if (stage === "the reply is read") await expect(page.state.gemination!.finish()).rejects.toThrow("conversation_mismatch");
  else await page.state.gemination!.cancel();
  expect({ choices: page.trace.choices, clickedIn: page.clickedIn, frames: page.trace.frames, closed: page.trace.closed }).toEqual(restored
    ? { choices: [quick.id, primary.id], clickedIn: ["tab-1", "tab-2"], frames: [restoredFrame(primary, null)], closed: ["tab-2 " + primary.id, "tab-1 " + primary.id] }
    : { choices: [quick.id], clickedIn: ["tab-1"], frames: [], closed: ["tab-1 " + quick.id] });
});

// A progress read can see the request's turn at an unlinked chat the user
// opened before the new chat's ID. No restoring click reaches that chat: a
// cancellation puts nothing back, and a timeout puts the account's choice back
// at the chat root.
test.each([
  { stage: "the client cancels", restored: false },
  { stage: "the reply times out", restored: true },
])("leaves the picker of an unlinked chat that replaced the request's turn after a progress read untouched when $stage", async ({ stage, restored }) => {
  const page = historyPage({ fresh: true, webModel: quick, answers: [undefined] });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  // The user opens chat B before Gemini assigns the new chat's ID; the request's turn is still shown there.
  page.view.href = savedRoot + "/chat-b";
  let progressRead = false;
  let cleanup: Promise<void> | undefined;
  page.afterProgress(() => {
    progressRead = true;
    // Gemini then shows B's own turn and answer, before any reply read.
    page.transcript.splice(0, page.transcript.length, userTurn("another prompt"), element("div", "answer from chat B"));
    if (stage === "the client cancels") cleanup = page.state.gemination!.cancel();
  });
  await expect(page.state.gemination!.finish()).rejects.toThrow("browser_timeout");
  await cleanup;
  expect({ progressRead, choices: page.trace.choices, clickedIn: page.clickedIn, frames: page.trace.frames, closed: page.trace.closed }).toEqual(restored
    ? { progressRead: true, choices: [quick.id, primary.id], clickedIn: ["tab-1", "tab-2"], frames: [restoredFrame(primary, null)], closed: ["tab-2 " + primary.id, "tab-1 " + primary.id] }
    : { progressRead: true, choices: [quick.id], clickedIn: ["tab-1"], frames: [], closed: ["tab-1 " + quick.id] });
});

// The request's turn can stay mounted beside another chat's own turn. The
// client disconnects, so no cleanup tab opens and that chat keeps its picker.
test.each([
  { scenario: "stays mounted but is no longer displayed", hidden: true },
  { scenario: "stays displayed", hidden: false },
])("leaves the picker of an unlinked chat untouched when the request's turn $scenario beside that chat's own turn", async ({ hidden }) => {
  const style: { display?: string } = {};
  const page = historyPage({ fresh: true, webModel: quick, userTurn: prompt => new FakeElement("user-query", {}, [prompt], style) });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  // The user opens chat B before Gemini assigns the new chat's ID. B's
  // distinct turn and answer render in another part of the document.
  page.view.href = savedRoot + "/chat-b";
  if (hidden) style.display = "none";
  page.transcript.push(userTurn("another prompt"), element("div", "answer from chat B"));
  // The client disconnects before any reply check.
  await page.state.gemination!.cancel();
  expect({ choices: page.trace.choices, frames: page.trace.frames, closed: page.trace.closed })
    .toEqual({ choices: [quick.id], frames: [], closed: ["tab-1 " + quick.id] });
});

// After a send at the root, a chat the user loads at any path keeps its
// picker: restoration never clicks in the request's tab, and the client
// disconnects, so no cleanup tab opens.
test.each([
  savedRoot + "/chat-b/",
  savedRoot + "/folder/chat-b",
  savedRoot + "/chat-b/?view=chat#section",
])("leaves the picker of a chat the user loads at %s untouched after a send at the root", async href => {
  const page = historyPage({ fresh: true, webModel: quick });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  expect(page.view.href).toBe(savedRoot);
  // The user loads that chat in a new document, which shows this account and
  // Quick, and the client disconnects.
  page.reloadDocument();
  page.view.href = href;
  await page.state.gemination!.cancel();
  expect({ choices: page.trace.choices, frames: page.trace.frames, closed: page.trace.closed })
    .toEqual({ choices: [quick.id], frames: [], closed: ["tab-1 " + quick.id] });
});

// Control: a fresh chat whose reply does not complete in time still gets the
// account's mode back, at the chat root rather than in the chat.
test("puts the account's mode back at the chat root when a fresh chat's reply times out after Gemini assigned its ID", async () => {
  const page = historyPage({ fresh: true, webModel: quick, answers: [undefined] });
  await expect(runPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ href: page.view.href, choices: page.trace.choices, clickedIn: page.clickedIn, frames: page.trace.frames, closed: page.trace.closed }).toEqual({
    href: savedRoot + "/" + savedId, choices: [quick.id, primary.id], clickedIn: ["tab-1", "tab-2"],
    frames: [restoredFrame(primary, null)], closed: ["tab-2 " + primary.id, "tab-1 " + primary.id],
  });
});

// The cleanup tab is read for Google's challenge before any restoring action.
// A challenge there starts the network cooldown after the reply, and the tab
// still closes without a click.
test("reports Google's challenge in the cleanup tab without a restoring click", async () => {
  const page = historyPage({ fresh: true, webModel: quick });
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  page.state.openTab = (url: string) => {
    const tab = openTab(url);
    const cleanup = page.tabs.get("tab-2");
    if (cleanup) cleanup.view.challenge = true;
    return tab;
  };
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await expect(page.state.gemination!.finish()).rejects.toThrow("google_sorry");
  expect({ frames: page.trace.frames.map(frame => frame.split(" ", 1)[0]), clickedIn: page.clickedIn, opened: page.trace.opened, closed: page.trace.closed })
    .toEqual({ frames: ["GEMINATION_REPLY/1"], clickedIn: ["tab-1"], opened: ["tab-1", "tab-2"], closed: ["tab-2 " + quick.id, "tab-1 " + quick.id] });
});

test("stops cleanup after observing a transient challenge while opening thinking levels", async () => {
  let observed = false;
  let escapesAfterChallenge = 0;
  const page = historyPage({ fresh: true, webModel: { ...quick, thinking: "High" },
    onPickerOpen(tab) {
      if (tab !== "tab-2" || observed) return;
      // The challenge appears for the next document read and then disappears.
      Object.defineProperty(page.tabs.get(tab)!.view, "challenge", { configurable: true, get() {
        if (observed) return false;
        observed = true;
        return true;
      } });
    },
    onPickerEscape() { if (observed) escapesAfterChallenge++; },
  });
  await expect(runPage(page.state)).rejects.toThrow("google_sorry");
  expect({ observed, escapesAfterChallenge, clicks: page.clickedIn }).toEqual({ observed: true, escapesAfterChallenge: 0, clicks: ["tab-1", "tab-1"] });
});

// The click that puts a preference back checks its document for Google's
// challenge itself: one that appears as the cleanup tab's picker reopens for
// the restoring choice stops it before the click.
test("puts nothing back when Google's challenge appears as the cleanup tab's picker reopens for the restoring choice", async () => {
  let openings = 0;
  const page = historyPage({
    fresh: true, webModel: quick,
    onPickerOpen(tab) {
      if (tab === "tab-2" && ++openings === 2) page.tabs.get("tab-2")!.view.challenge = true;
    },
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await expect(page.state.gemination!.finish()).rejects.toThrow("google_sorry");
  expect({ openings, frames: page.trace.frames.map(frame => frame.split(" ", 1)[0]), clickedIn: page.clickedIn, closed: page.trace.closed })
    .toEqual({ openings: 2, frames: ["GEMINATION_REPLY/1"], clickedIn: ["tab-1"], closed: ["tab-2 " + quick.id, "tab-1 " + quick.id] });
});

// A failed request's own chat is read for Google's refusal before any
// restoration, so a challenge that replaced the reply's toolbar stops the
// request before the cleanup tab opens.
test("opens no cleanup tab when the failed request's chat already shows Google's challenge", async () => {
  const page = historyPage({ fresh: true, webModel: quick, answers: [undefined] });
  // The challenge replaces the reply's toolbar after the resend decision's progress read.
  page.afterProgress(() => { page.view.challenge = true; });
  await expect(runPage(page.state)).rejects.toThrow("google_sorry");
  expect({ frames: page.trace.frames, clickedIn: page.clickedIn, opened: page.trace.opened, closed: page.trace.closed })
    .toEqual({ frames: [], clickedIn: ["tab-1"], opened: ["tab-1"], closed: ["tab-1 " + quick.id] });
});

// The displayed prompt is laid out as a browser shows it: block-level elements,
// line breaks and Gemini's per-line elements separate words; hidden text and
// screen-reader labels do not count.
test.each<{ scenario: string; prompt: string; turn: FakeElement; observed: string | string[] }>([
  { scenario: "a prompt whose words run together on screen", prompt: "now here", turn: userTurn("nowhere"), observed: "conversation_mismatch" },
  { scenario: "one line element per prompt line", prompt: "line1\nline2", turn: labelledTurn("line1\nline2"), observed: ["shown answer"] },
  {
    scenario: "inline elements inside one word", prompt: "nowhere", observed: ["shown answer"],
    turn: new FakeElement("user-query", {}, [element("p", element("span", "now"), element("span", "here"))]),
  },
  {
    scenario: "a label hidden with display none", prompt: "fixture", observed: ["shown answer"],
    turn: new FakeElement("user-query", {}, [new FakeElement("span", {}, ["You said "], { display: "none" }), element("p", "fixture")]),
  },
  {
    scenario: "a label hidden with visibility", prompt: "fixture", observed: ["shown answer"],
    turn: new FakeElement("user-query", {}, [new FakeElement("span", {}, ["You said "], { visibility: "hidden" }), element("p", "fixture")]),
  },
  {
    scenario: "a localized screen-reader label with a full box", prompt: "fixture", observed: ["shown answer"],
    turn: new FakeElement("user-query", {}, [new FakeElement("span", { class: "gds-screen-reader-only" }, ["Vous avez dit "]), element("p", "fixture")]),
  },
  {
    // Gemini marks each displayed line aria-hidden and moves the question into
    // a screen-reader label beside it, so a hidden attribute on the line itself
    // cannot make the turn's text empty.
    scenario: "displayed line elements marked aria-hidden", prompt: "fixture", observed: ["shown answer"],
    turn: new FakeElement("user-query", {}, [
      new FakeElement("div", { class: "query-text" }, [
        new FakeElement("h5", { class: "cdk-visually-hidden screen-reader-user-query-label" }, ["말씀하신 내용 fixture"]),
        new FakeElement("p", { class: "query-text-line", "aria-hidden": "true" }, [element("span", "fixture")]),
      ]),
    ]),
  },
  {
    // Only rendered line elements get the exemption; any other aria-hidden
    // subtree still contributes nothing.
    scenario: "an aria-hidden subtree inside a rendered line", prompt: "fixture", observed: ["shown answer"],
    turn: new FakeElement("user-query", {}, [element("p", new FakeElement("span", { "aria-hidden": "true" }, ["hidden"]), "fixture")]),
  },
])("compares the prompt with the text the user turn displays for $scenario", async ({ prompt, turn, observed }) => {
  const page = historyPage({ fresh: true, prompt, userTurn: () => turn });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.view.href = savedRoot + "/" + savedId;
  page.transcript.push(element("div", "shown answer"));
  expect(await page.state.gemination!.finish().then(
    () => page.trace.frames.map(frame => JSON.parse(frame.slice("GEMINATION_REPLY/1 ".length)).text),
    (error: Error) => error.message,
  )).toEqual(observed);
});

// Property for the displayed-question check (#31). The check accepts a turn
// exactly when its displayed words are the prompt's. This holds for any prompt
// and any of Gemini's line layouts: with or without aria-hidden on the line
// elements, a screen-reader label that repeats the prompt, an edit control,
// inline elements splitting a word, and hidden text inside a line.
// The label cannot stand in for lines that differ. An aria-hidden element
// around the lines still hides them; that layout is not generated.
test("accepts a displayed question exactly when its shown words are the prompt's, across generated layouts", async () => {
  const vocabulary = ["alpha", "beta", "gamma", "needle", "x", "7", "é", "end."];
  const hiddenText = [
    () => new FakeElement("span", { "aria-hidden": "true" }, ["zzz"]),
    () => new FakeElement("span", {}, ["zzz"], { display: "none" }),
    () => new FakeElement("span", {}, ["zzz"], { visibility: "hidden" }),
    () => new FakeElement("span", { class: "cdk-visually-hidden" }, ["zzz"]),
    () => element("mat-icon", "zzz"),
  ];
  const wrong: string[] = [];
  for (let seed = 1; seed <= 200; seed++) {
    const random = seeded(seed);
    const lines = Array.from({ length: random.int(1, 4) }, () =>
      Array.from({ length: random.int(1, 4) }, () => random.pick(vocabulary)).join(" "));
    const prompt = lines.join("\n");
    // In a quarter of the cases the first displayed word is another word.
    const differs = random.int(0, 3) === 0;
    const shown = differs ? [lines[0]!.replace(/^\S+/, "zzz"), ...lines.slice(1)] : lines;
    const lineElement = (text: string) => {
      const cut = random.int(0, text.length);
      const parts: (FakeElement | string)[] = [text.slice(0, cut), element("span", text.slice(cut))];
      if (random.bool()) parts.splice(random.int(0, parts.length), 0, random.pick(hiddenText)());
      return new FakeElement("p", { class: "query-text-line", ...(random.bool() ? { "aria-hidden": "true" } : {}) }, parts);
    };
    const labelClass = random.pick([undefined, "cdk-visually-hidden", "cdk-visually-hidden screen-reader-user-query-label", "gds-screen-reader-only"]);
    const label = labelClass ? [new FakeElement(random.bool() ? "h5" : "span", { class: labelClass }, ["You said " + prompt])] : [];
    const labelInside = random.bool();
    const turn = new FakeElement("user-query", {}, [
      ...(labelInside ? [] : label),
      ...(random.bool() ? [element("button", element("mat-icon", "edit"))] : []),
      new FakeElement("div", { class: "query-text" }, [...(labelInside ? label : []), ...shown.map(lineElement)]),
    ]);
    const page = historyPage({ fresh: true, prompt, userTurn: () => turn });
    page.view.answered = false;
    await pageScript.runInNewContext(page.state);
    await submitPage(page.state);
    page.view.href = savedRoot + "/" + savedId;
    page.transcript.push(element("div", "shown answer"));
    const outcome = await page.state.gemination!.finish().then(() => "read", () => page.state.gemination!.mismatch?.check ?? "failed");
    if (outcome !== (differs ? "turn_text_differs" : "read")) wrong.push(`seed ${seed}: ${outcome}`);
  }
  expect(wrong).toEqual([]);
});

test("continues reading the same chat across query and fragment changes", async () => {
  const page = historyPage({ fresh: true });
  page.view.answered = false;
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  page.view.href = savedRoot + "/" + savedId + "?view=chat";
  page.duringProgress(() => { page.view.href = savedRoot + "/" + savedId + "#section"; page.transcript.push(element("div", "same answer")); });
  await page.state.gemination!.finish(true);
  expect(JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length))).toEqual({ text: "same answer" });
});

test.each([
  { picker: false, listModels: false },
  { initialMode: quick, submenu: false, listModels: true },
  { initialMode: quick, submenu: false, webModel: primary },
])("returns the fresh answer without a native receipt for unreadable picker settings %p", async options => {
  const page = historyPage({ fresh: true, ...options });
  await runPage(page.state);
  const frame = JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length));
  expect(frame.text).toBe("new answer");
  expect(frame.conversation).toBeUndefined();
  expect(frame.resumable).toBeUndefined();
  expect(page.trace.sends).toHaveLength(1);
});

test("returns verified follow-up coordinates without another receipt when the saved picker's levels are unreadable", async () => {
  const page = historyPage({ submenu: false });
  await runPage(page.state);
  expect(JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length))).toEqual({
    text: "new answer", conversation: { id: savedId, turns: 2 }, resumable: false,
  });
  expect(page.trace.sends).toEqual([quick.id]);
});

test("restores the observed saved-chat mode if enumerating its picker fails", async () => {
  const page = historyPage({ failOpenedModeRead: true });
  await expect(runPage(page.state)).rejects.toThrow("mode list disappeared");
  expect({ choices: page.trace.choices, fills: page.trace.fills, sends: page.trace.sends }).toEqual({ choices: [primary.id], fills: [], sends: [] });
});

test.each([
  { scenario: "the tab opens another chat on this account", expected: "Medium", error: "conversation_mismatch" },
  { scenario: "the user selects High in the other chat", userLevel: "High", expected: "High", error: "conversation_mismatch" },
  { scenario: "the tab switches accounts after the read", newAccount: true, expected: "Medium", error: "account_mismatch" },
  { scenario: "another account supplied the observed level", otherAtRead: true, expected: "Medium", error: "account_mismatch" },
])("restores the owned level recorded at the saved-chat read only in that chat when $scenario", async ({ userLevel, newAccount, otherAtRead, expected, error }) => {
  const page = historyPage({
    initialMode: quick, savedMode: quick, savedLevel: "Medium",
    onSavedModeRead(view) { if (otherAtRead) view.email = "second@example.org"; },
    onSavedLevelRead(view) {
      if (!newAccount) view.href = savedRoot + "/other";
      view.email = newAccount ? "second@example.org" : email;
      if (userLevel) page.changeSelection({ thinking: userLevel });
    },
  });
  await expect(runPage(page.state)).rejects.toThrow(error);
  expect(page.thinking.selected[quick.id]).toBe(expected);
  expect(page.thinking.choices).toEqual([]);
  expect(page.trace.sends).toEqual([]);
});

test("rejects a completed shortened history before the reply deadline", async () => {
  const page = historyPage({ expectedTurns: 2 });
  await expect(runPage(page.state)).rejects.toThrow("conversation_mismatch");
  expect(page.historyWaits).toEqual([12_000]);
  expect(page.elapsed()).toBe(12_000);
  expect(page.trace.fills).toEqual([]);
  expect(page.trace.sends).toEqual([]);
});

test.each([0, 1])("waits for saved history that mounts asynchronously after first paint with %i responses", async initialTurns => {
  const page = historyPage({ expectedTurns: 2, initialTurns, loadAfterMs: 3_200 });
  await runPage(page.state);
  expect(page.elapsed()).toBe(3_200);
  expect(page.trace.sends).toEqual([quick.id]);
  expect(JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length)).conversation.turns).toBe(3);
});

test("keeps waiting for visibly loading saved history past the initial mount interval", async () => {
  const page = historyPage({ expectedTurns: 2, initialTurns: 1, busyUntilMs: 13_500, loadAfterMs: 13_500 });
  await runPage(page.state);
  expect(page.historyWaits).toContain(12_000);
  expect(page.elapsed()).toBe(13_500);
  expect(page.trace.sends).toEqual([quick.id]);
  expect(JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length)).conversation.turns).toBe(3);
});

// A refused dispatch still puts the account's mode back, unless the document
// no longer shows the saved chat or this account.
const dispatchChanges: { scenario: string; change: (page: HistoryState) => void; error?: string; frames: string[] }[] = [
  { scenario: "the clicked button's document changes chat", change: page => { page.view.href += "-other"; }, frames: [] },
  { scenario: "the button's document changes account", change: page => { page.view.email = "second@example.org"; }, error: "account_mismatch", frames: [] },
  { scenario: "a regenerated answer retains the nonce", change: page => { page.transcript[0] = element("div", element("blockquote", codeBlock(oldCall.replace("original", "regenerated")))); }, frames: [restoredFrame(primary, null)] },
  { scenario: "the quoted call becomes top-level", change: page => { page.transcript[0] = element("div", codeBlock(oldCall)); }, frames: [restoredFrame(primary, null)] },
  { scenario: "a parallel turn is appended", change: page => { page.transcript.push(element("div", "parallel reply")); }, frames: [restoredFrame(primary, null)] },
  { scenario: "the editor is detached", change: page => { page.view.attached = false; }, frames: [restoredFrame(primary, null)] },
  { scenario: "the editor draft is replaced", change: page => { page.view.prompt = "another draft"; }, frames: [restoredFrame(primary, null)] },
  { scenario: "a replacement editor contains the same draft", change: page => { page.view.replaced = true; }, frames: [restoredFrame(primary, null)] },
];

test.each(dispatchChanges)("refuses continuation dispatch when $scenario", async ({ change, error, frames }) => {
  const page = historyPage();
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  change(page);
  await expect(api.submit(false)).rejects.toThrow(error ?? "conversation_mismatch");
  expect(page.trace.sends).toEqual([]);
  expect(page.trace.frames).toEqual(frames);
});

test.each([
  { scenario: "another chat opens", edit: { href: savedRoot + "/other" }, error: "conversation_mismatch" },
  { scenario: "the user selects another mode in another chat", edit: { href: savedRoot + "/other" }, userMode: carbon.id, error: "conversation_mismatch" },
  { scenario: "the document displays another account", edit: { email: "second@example.org" }, error: "account_mismatch" },
  { scenario: "the verified previous reply is regenerated", edit: {}, regenerate: true, error: "conversation_mismatch", frames: [restoredFrame(primary, null)] },
])("withholds a completed follow-up if $scenario", async ({ edit, regenerate, userMode, error, frames = [] }) => {
  const page = historyPage();
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  Object.assign(page.view, edit);
  if (userMode) page.changeSelection({ mode: userMode });
  if (regenerate) page.transcript[0] = element("div", "regenerated");
  await expect(page.state.gemination!.finish()).rejects.toThrow(error);
  expect(page.trace.frames).toEqual([...frames]);
  expect(page.trace.sends).toEqual([quick.id]);
  // Restoration changes only the saved chat's picker.
  expect(page.trace.choices).toEqual(regenerate ? [primary.id] : []);
});

test("a stale history digest restores the fresh picker without filling the follow-up", async () => {
  const page = historyPage({ hash: replyHash(quotedReply + " changed") });
  await expect(runPage(page.state)).rejects.toThrow("conversation_mismatch");
  expect({ fills: page.trace.fills, choices: page.trace.choices }).toEqual({ fills: [], choices: [primary.id] });
});

test("a stalled continuation times out without another send or chat", async () => {
  const page = historyPage();
  page.view.answered = false;
  await expect(runPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ sends: page.trace.sends, frames: page.trace.frames, tabs: page.trace.opened }).toEqual({ sends: [quick.id], frames: [restoredFrame(primary, null)], tabs: ["tab-1", "tab-2"] });
});

test.each([false, true])("restores the fresh-chat mode after a saved-chat override (user reselected saved mode %p)", async userChanged => {
  const page = historyPage({ savedMode: carbon, webModel: { ...quick, thinking: "High" } });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  if (userChanged) page.changeSelection({ mode: carbon.id });
  await page.state.gemination!.finish();
  expect(page.trace.sends).toEqual([quick.id]);
  expect(page.trace.choices).toEqual(userChanged ? [quick.id] : [quick.id, primary.id]);
  expect(page.trace.closed.at(-1)).toBe("tab-2 " + (userChanged ? carbon.id : primary.id));
  expect(page.thinking.selected[quick.id]).toBe(userChanged ? "High" : "Low");
});

test.each([
  { scenario: "the request still owns the picker", user: {}, mode: quick.id, level: "Low" },
  { scenario: "the user selected another mode", user: { mode: carbon.id }, mode: carbon.id, level: "High" },
  { scenario: "the user reselected the saved chat's level", user: { thinking: "Medium" }, mode: quick.id, level: "Medium" },
])("cancels a saved-chat mode and level override once when $scenario", async ({ user, mode, level }) => {
  const page = historyPage({ initialMode: quick, savedMode: quick, savedLevel: "Medium", webModel: { ...quick, thinking: "High" } });
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  await api.prepare();
  page.changeSelection(user);
  await Promise.all([api.cancel(), api.cancel()]);
  await expect(api.submit(false)).rejects.toThrow("browser_cancelled");
  expect(page.trace.sends).toEqual([]);
  expect(page.trace.closed).toEqual(["tab-1 " + quick.id, "tab-2 " + mode]);
  expect(page.thinking.selected[quick.id]).toBe(level);
});

test.each([
  { defaultModeId: quick.id, selected: quick.id },
  { defaultModeId: "ffffffffffffffff", error: "web_model_mismatch" },
  { defaultModeId: quick.id, webModel: carbon, selected: carbon.id },
])("resolves configured mode $defaultModeId against the picker unless explicitly overridden", async ({ defaultModeId, webModel, selected, error }) => {
  const page = historyPage({ fresh: true, includeConversation: false, webModel, defaultModeId });
  if (error) await expect(runPage(page.state)).rejects.toThrow(error);
  else await runPage(page.state);
  expect(page.trace.sends).toEqual(selected ? [selected] : []);
  expect(page.trace.closed).toEqual(selected ? ["tab-2 " + primary.id, "tab-1 " + primary.id] : ["tab-1 " + primary.id]);
});

test("refuses an unknown malformed menu item before selecting a named model", async () => {
  const page = pickerPage({ webModel: quick, extraItem: { id: "unknown_MODE_CATEGORY_PRO", label: "Pro" } });
  await expect(runPage(page.state)).rejects.toThrow("web_model_mismatch");
  expect(page.trace.choices).toEqual([]);
  expect(page.trace.sends).toEqual([]);
});

// Only the requested mode's thinking levels are read: once after checking it.
test.each([
  { scenario: "Gemini answers", options: {}, frames: [listedReply("answer", quick, quickLevels), restoredFrame(primary, null)], choices: [quick.id, primary.id], final: primary.id },
  { scenario: "the menu includes an upgrade offer", options: { extraItem: { id: "upsell_MODE_CATEGORY_PRO", label: "Quick" } }, frames: [listedReply("answer", quick, quickLevels), restoredFrame(primary, null)], choices: [quick.id, primary.id], final: primary.id },
  { scenario: "the reply is empty", options: { answers: [""] }, error: "empty_response", frames: [restoredFrame(primary, null)], choices: [quick.id, primary.id], final: primary.id },
  // The user's own choice wins over the one this request replaced.
  { scenario: "the user checks another model while Gemini replies", options: { userChoice: carbon.id }, frames: [listedReply("answer", quick, quickLevels)], choices: [quick.id], final: carbon.id },
  // The request's own tab showing another account does not stop the account's
  // choice going back in the cleanup tab at this account's chat root.
  { scenario: "another account shows when the reply is read", options: { otherAccountAfterSend: true }, error: "account_mismatch", frames: [restoredFrame(primary, null)], choices: [quick.id, primary.id], final: primary.id },
])("checks the requested web model in the request's tab before filling and puts the account's choice back when $scenario", async ({ options, error, frames = [], choices, final }) => {
  const page = pickerPage({ webModel: quick, ...options });
  if (error) await expect(runPage(page.state)).rejects.toThrow(error);
  else await runPage(page.state);
  expect({ ...page.trace, menuClicks: undefined, opens: page.thinking.opens }).toEqual({
    opened: ["tab-1", "tab-2"], closed: ["tab-2 " + final, "tab-1 " + final], frames: [...frames], fills: [quick.id], sends: [quick.id], choices: [...choices], menuClicks: undefined, opens: 1,
  });
});

test.each([true, false])("restores the model and level within the driver deadline on reply timeout (level closes picker: %p)", async levelClickCloses => {
  const page = pickerPage({
    webModel: { ...quick, thinking: "High" }, answers: [undefined], allowResend: false,
    elapsedBeforePage: 8_000, levelClickCloses,
  });

  await expect(runPage(page.state)).rejects.toThrow("browser_timeout");
  expect({ closed: page.trace.closed, sends: page.trace.sends, level: page.thinking.selected[quick.id] }).toEqual({
    closed: ["tab-2 " + primary.id, "tab-1 " + primary.id], sends: [quick.id], level: "Low",
  });
  expect(page.elapsed()).toBeLessThan(115_000);
});

test.each(["fill", "account visibility", "account label"] as const)("restores the picker before the driver expires when preparation stalls at %s", async slowPreparation => {
  const page = pickerPage({
    webModel: { ...quick, thinking: "High" }, elapsedBeforePage: 105_000, slowPreparation,
  });

  const [outcome] = await Promise.allSettled([runPage(page.state)]);
  expect({ outcome, closed: page.trace.closed, sends: page.trace.sends, level: page.thinking.selected[quick.id] }).toMatchObject({
    outcome: { status: "rejected", reason: { message: "browser_timeout" } },
    closed: ["tab-1 " + primary.id], sends: [], level: "Low",
  });
  expect(page.elapsed()).toBeLessThan(115_000);
});

test("mode picker recovery dismisses the periodic table on reopening and sends exactly once", async () => {
  const page = pickerPage({ webModel: quick, periodicAt: 2 });
  await runPage(page.state);
  expect(page.panelKeys).toEqual(["Escape"]);
  expect(page.trace.fills).toEqual([quick.id]);
  expect(page.trace.sends).toEqual([quick.id]);
});

test("mode picker recovery waits through a 12 s delay and sends exactly once", async () => {
  const page = pickerPage({ webModel: quick, menuReadyAt: 12_000 });
  await runPage(page.state);
  expect(page.menuAttempts.filter(at => at < 12_000)).toEqual([0, 7_500]);
  expect(page.trace.fills).toEqual([quick.id]);
  expect(page.trace.sends).toEqual([quick.id]);
});

test("mode picker recovery reports PickerTimeout after two attempts without sending", async () => {
  const page = pickerPage({ webModel: quick, menuReadyAt: Infinity });
  // The driver supplies an absolute deadline. Only the page clock advances on a blocked click.
  const epoch = Date.now();
  page.state.Date = { now: () => epoch + page.elapsed() };
  const context = createContext(page.state);
  const result = runPageDriver({
    prompt: "fixture", webModel: quick, allowResend: false, minSendIntervalMs: 0,
    cooldownPath: join(tmpdir(), crypto.randomUUID()),
  }, new AbortController().signal, {
    email, async connect() {}, async close() {},
    async repl(code) {
      const start = page.trace.frames.length;
      await new Script("(async () => {\n" + code + "\n})()").runInContext(context);
      return page.trace.frames.slice(start);
    },
  });
  await expect(result).rejects.toMatchObject({
    message: "browser_timeout", exitCode: 124,
    detail: { step: "open_picker", name: "PickerTimeout" },
  });
  expect(page.menuAttempts).toEqual([0, 7_500]);
  expect(page.elapsed()).toBe(15_000);
  expect(page.trace.fills).toEqual([]);
  expect(page.trace.sends).toEqual([]);
});

test.each([
  { scenario: "an unknown mode ID", webModel: { id: "4444444444444444", label: "Quick" }, choices: [] },
  { scenario: "another label for the mode ID", webModel: { id: quick.id, label: "Quick Pro" }, choices: [] },
  { scenario: "a picker that keeps its choice", webModel: quick, sticky: true, choices: [quick.id] },
  { scenario: "no model picker", webModel: quick, picker: false, choices: [] },
])("fails closed with web_model_mismatch and sends nothing for $scenario", async ({ webModel, sticky, picker, choices }) => {
  const page = pickerPage({ webModel, sticky, picker });
  await expect(runPage(page.state)).rejects.toThrow("web_model_mismatch");
  expect({ opened: page.trace.opened, closed: page.trace.closed, fills: page.trace.fills, sends: page.trace.sends, choices: page.trace.choices })
    .toEqual({ opened: ["tab-1"], closed: ["tab-1 " + primary.id], fills: [], sends: [], choices: [...choices] });
});

test("puts the account's choice back when filling the prompt fails after the requested model was checked", async () => {
  const page = pickerPage({ webModel: quick, fillError: "locator.fill: Target page, context or browser has been closed" });
  await expect(runPage(page.state)).rejects.toThrow("locator.fill");
  expect({ closed: page.trace.closed, sends: page.trace.sends, choices: page.trace.choices })
    .toEqual({ closed: ["tab-1 " + primary.id], sends: [], choices: [quick.id, primary.id] });
});

// A readable change uses the request's bounded reselection; a label that no
// longer matches cannot be verified.
test.each([
  { scenario: "the checked model changes", afterFill: { mode: carbon.id }, reselected: true, final: carbon.id, choices: [quick.id, carbon.id], levels: [], restored: [restoredFrame(carbon, null)] },
  { scenario: "the checked model gets a new label", thinking: "High", afterFill: { label: "Quick Pro" }, reselected: false, final: quick.id, choices: [], levels: [], restored: [] },
  { scenario: "the checked thinking level changes", thinking: "High", afterFill: { thinking: "Medium" }, reselected: true, final: quick.id, choices: [], levels: ["High", "Medium"], restored: [restoredFrame(quick, "Medium")] },
])("reselects the requested picker only if it stays verifiable when $scenario during prompt fill", async ({ afterFill, thinking, reselected, final, choices, levels, restored }) => {
  const page = pickerPage({ webModel: { ...quick, thinking }, checkedMode: quick, level: "High", afterFill });
  if (reselected) await runPage(page.state);
  else await expect(runPage(page.state)).rejects.toThrow("web_model_mismatch");
  expect({ closed: page.trace.closed, fills: page.trace.fills, sends: page.trace.sends, frames: page.trace.frames, choices: page.trace.choices, levels: page.thinking.choices }).toEqual({
    closed: reselected ? ["tab-2 " + final, "tab-1 " + final] : ["tab-1 " + final], fills: [quick.id], sends: reselected ? [quick.id] : [],
    frames: reselected ? [listedReply("answer", quick, quickLevels), ...restored] : [], choices: [...choices], levels: [...levels],
  });
  if (reselected) expect(page.thinking.sent).toEqual(["High"]);
});

test.each([
  { scenario: "another mode is checked", change: { mode: carbon.id }, reselected: true, final: carbon.id },
  { scenario: "the checked mode is renamed", change: { label: "Quick Pro" }, reselected: false, final: quick.id },
  { scenario: "another thinking level is checked", change: { thinking: "Medium" }, reselected: true, final: quick.id },
])("reselects a stale picker after prompt preparation only if it stays verifiable when $scenario", async ({ change, reselected, final }) => {
  let filled = false;
  const fixture = pickerPage({
    webModel: { ...quick, thinking: "High" }, checkedMode: quick, level: "High",
    onFill() { filled = true; },
    onPickerOpen() {
      if (!filled) return;
      filled = false;
      fixture.changeSelection(change);
    },
  });

  if (reselected) await runPage(fixture.state);
  else await expect(runPage(fixture.state)).rejects.toThrow("web_model_mismatch");
  expect({ sends: fixture.trace.sends, sent: fixture.thinking.sent, closed: fixture.trace.closed }).toEqual({
    sends: reselected ? [quick.id] : [], sent: reselected ? ["High"] : [], closed: reselected ? ["tab-2 " + final, "tab-1 " + final] : ["tab-1 " + final],
  });
});

test.each([
  { scenario: "another mode", change: { mode: carbon.id }, reselected: true },
  { scenario: "another thinking level", change: { thinking: "Medium" }, reselected: true },
  { scenario: "a renamed mode", change: { label: "Quick Pro" }, reselected: false },
])("rereads a dismissed post-fill picker and reselects $scenario only if it stays verifiable", async ({ change, reselected }) => {
  let filled = false;
  const fixture = pickerPage({
    webModel: { ...quick, thinking: "High" }, checkedMode: quick, level: "High",
    onFill() { filled = true; },
    // The user changes the picker and closes it before the page dismisses it.
    onCheckedModeRead() {
      if (!filled) return;
      filled = false;
      fixture.changeSelection(change);
      fixture.setPickerOpen(false);
    },
  });

  if (reselected) await runPage(fixture.state);
  else await expect(runPage(fixture.state)).rejects.toThrow("web_model_mismatch");
  expect({ sends: fixture.trace.sends, sent: fixture.thinking.sent }).toEqual({
    sends: reselected ? [quick.id] : [], sent: reselected ? ["High"] : [],
  });
});

test.each([
  { scenario: "the checked model changes", change: { mode: carbon.id }, final: carbon.id },
  { scenario: "the checked model is renamed", change: { label: "Quick Pro" }, final: quick.id },
])("sends nothing when $scenario during dispatch picker enumeration", async ({ change, final }) => {
  let filled = false;
  const fixture = pickerPage({
    webModel: quick, checkedMode: quick,
    onFill() { filled = true; },
    onModeRead() { if (filled) fixture.changeSelection(change); },
  });

  await expect(runPage(fixture.state)).rejects.toThrow("web_model_mismatch");
  expect({ fills: fixture.trace.fills, sends: fixture.trace.sends, closed: fixture.trace.closed })
    .toEqual({ fills: [quick.id], sends: [], closed: ["tab-1 " + final] });
});

test("sends nothing when the account changes during post-fill picker verification", async () => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, afterFill: { account: "other@example.org" } });
  await expect(runPage(page.state)).rejects.toThrow("account_mismatch");
  expect({ fills: page.trace.fills, sends: page.trace.sends, choices: page.trace.choices, closed: page.trace.closed }).toEqual({
    fills: [quick.id], sends: [], choices: [quick.id], closed: ["tab-1 " + quick.id],
  });
});

test.each([
  { scenario: "mode", webModel: quick, checkedMode: primary },
  { scenario: "thinking level", webModel: { ...quick, thinking: "High" }, checkedMode: quick },
])("leaves the other account's picker alone if it switches before the requested $scenario click", async ({ webModel, checkedMode }) => {
  const fixture = pickerPage({ webModel, checkedMode, accountChangesBeforeChoice: true });
  await expect(runPage(fixture.state)).rejects.toThrow("account_mismatch");
  expect({ sends: fixture.trace.sends, modeChanges: fixture.trace.choices, levelChanges: fixture.thinking.choices, closed: fixture.trace.closed })
    .toEqual({ sends: [], modeChanges: [], levelChanges: [], closed: ["tab-1 " + checkedMode.id] });
});

test.each([
  { scenario: "the user selects another model", switchMode: true, final: carbon.id },
  { scenario: "the options are reordered", switchMode: false, final: quick.id },
])("leaves thinking preferences untouched when $scenario before the forward click", async ({ switchMode, final }) => {
  const available = [...quickLevels];
  let openings = 0;
  const fixture = pickerPage({
    webModel: { ...quick, thinking: "High" }, checkedMode: quick,
    levels: { [quick.id]: available, [carbon.id]: quickLevels },
    onPickerOpen() { if (++openings === 2 && switchMode) fixture.changeSelection({ mode: carbon.id }); },
    onLevelRead() { if (openings === 2 && !switchMode && available[0] === "Low") available.reverse(); },
  });

  await expect(runPage(fixture.state)).rejects.toThrow("web_model_mismatch");
  expect({ sends: fixture.trace.sends, closed: fixture.trace.closed, changes: fixture.thinking.choices, selected: fixture.thinking.selected })
    .toEqual({ sends: [], closed: ["tab-1 " + final], changes: [], selected: { [quick.id]: "Low", [carbon.id]: "Low" } });
});

test.each(["choosing", "restoring"] as const)("clicks the validated thinking level if the submenu reorders while %s", async action => {
  const available = [...quickLevels];
  const fixture = pickerPage({
    webModel: { ...quick, thinking: "High" }, checkedMode: quick, levels: { [quick.id]: available },
    onLevelChecked(label) { if (label === (action === "choosing" ? "High" : "Low")) available.reverse(); },
  });

  await runPage(fixture.state);
  expect({ sends: fixture.thinking.sent, clicks: fixture.thinking.choices, final: fixture.thinking.selected[quick.id] }).toEqual({
    sends: ["High"], clicks: ["High", "Low"], final: "Low",
  });
});

test.each([carbon.id, quick.id])("restores the mode actually displaced by the forward click (%s)", async original => {
  let openings = 0;
  const page = pickerPage({
    webModel: quick,
    onPickerOpen() { if (++openings === 2) page.changeSelection({ mode: original }); },
  });

  await runPage(page.state);
  expect({ sends: page.trace.sends, choices: page.trace.choices, closed: page.trace.closed }).toEqual({
    sends: [quick.id], choices: original === quick.id ? [] : [quick.id, original],
    closed: original === quick.id ? ["tab-1 " + original] : ["tab-2 " + original, "tab-1 " + original],
  });
});

test.each(["Medium", "High"])("restores the thinking level actually displaced by the forward click (%s)", async original => {
  let openings = 0;
  const page = pickerPage({
    webModel: { ...quick, thinking: "High" }, checkedMode: quick,
    onPickerOpen() { if (++openings === 2) page.changeSelection({ thinking: original }); },
  });

  await runPage(page.state);
  expect({ sends: page.thinking.sent, choices: page.thinking.choices, final: page.thinking.selected[quick.id] }).toEqual({
    sends: ["High"], choices: original === "High" ? [] : ["High", original], final: original,
  });
});

test.each([
  { scenario: "not asked to list models", options: {}, menuClicks: 0, frame: 'GEMINATION_REPLY/1 {"text":"answer"}' },
  { scenario: "asked to list models", options: { listModels: true }, menuClicks: 1, frame: listedReply("answer", primary, []) },
  { scenario: "the menu includes an upgrade offer", options: { listModels: true, extraItem: { id: "upsell_MODE_CATEGORY_PRO", label: "Pro" } }, menuClicks: 1, frame: listedReply("answer", primary, []) },
  // A plain request does not depend on the picker.
  { scenario: "asked to list models without a picker", options: { listModels: true, picker: false }, menuClicks: 0, frame: 'GEMINATION_REPLY/1 {"text":"answer"}' },
])("sends a plain request with the model on screen when $scenario", async ({ options, menuClicks, frame }) => {
  const page = pickerPage(options);
  await runPage(page.state);
  expect(page.trace).toEqual({
    opened: ["tab-1"], closed: ["tab-1 " + primary.id], frames: [frame], fills: [primary.id], sends: [primary.id], choices: [], menuClicks,
  });
});

test("keeps the requested model through a resend and puts the account's choice back once", async () => {
  const page = pickerPage({ webModel: quick, answers: [undefined, "second chat"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ ...page.trace, menuClicks: undefined }).toEqual({
    opened: ["tab-1", "tab-2", "tab-3"], closed: ["tab-3 " + primary.id, "tab-2 " + primary.id, "tab-1 " + primary.id],
    frames: ["GEMINATION_RESEND/1", listedReply("second chat", quick, quickLevels), restoredFrame(primary, null)], fills: [quick.id, quick.id], sends: [quick.id, quick.id],
    choices: [quick.id, primary.id], menuClicks: undefined,
  });
});

test.each([
  { scenario: "a mode with thinking levels", options: { checkedMode: quick }, frame: listedReply("answer", quick, quickLevels), sent: ["Low"] },
  // The mode's levels stay unknown, and the request still lists the modes.
  { scenario: "a level submenu that does not open", options: { checkedMode: quick, submenu: false }, frame: listedReply("answer"), sent: ["Low"] },
  { scenario: "a level submenu without a selected level", options: { checkedMode: quick, level: "None" }, frame: listedReply("answer"), sent: ["None"] },
  { scenario: "a level submenu repeating a label", options: { checkedMode: quick, levels: { [quick.id]: ["Low", "High", "High"] } }, frame: listedReply("answer"), sent: ["Low"] },
  { scenario: "a level submenu with a blank label", options: { checkedMode: quick, levels: { [quick.id]: ["Low", " "] } }, frame: listedReply("answer"), sent: ["Low"] },
])("lists the checked mode's thinking levels without changing them for $scenario", async ({ options, frame, sent }) => {
  const page = pickerPage({ listModels: true, ...options });
  await runPage(page.state);
  expect({ opened: page.trace.opened, frames: page.trace.frames, choices: page.trace.choices, levels: page.thinking.choices, sent: page.thinking.sent })
    .toEqual({ opened: ["tab-1"], frames: [frame], choices: [], levels: [], sent: [...sent] });
});

test.each([
  { scenario: "another mode is checked", options: {}, choices: [quick.id, primary.id], levels: ["High", "Low"], final: "Low", restored: [restoredFrame(primary, null)] },
  { scenario: "another mode with thinking levels is checked", options: { checkedMode: carbon, levels: { [quick.id]: quickLevels, [carbon.id]: quickLevels } }, choices: [quick.id, carbon.id], levels: ["High", "Low"], final: "Low", restored: [restoredFrame(carbon, "Low")] },
  { scenario: "the mode is checked at another level", options: { checkedMode: quick }, choices: [], levels: ["High", "Low"], final: "Low", restored: [restoredFrame(quick, "Low")] },
  { scenario: "the level is already selected", options: { checkedMode: quick, level: "High" }, choices: [], levels: [], final: "High", restored: [] },
  // The user's own level wins; the mode is still put back.
  { scenario: "the user picks another level while Gemini replies", options: { userLevel: "Medium" }, choices: [quick.id, primary.id], levels: ["High"], final: "Medium", restored: [restoredFrame(primary, null)] },
  { scenario: "a level click leaves the picker open", options: { levelClickCloses: false }, choices: [quick.id, primary.id], levels: ["High", "Low"], final: "Low", restored: [restoredFrame(primary, null)] },
  { scenario: "the submenu marks its level with aria-checked", options: { ariaLevels: true }, choices: [quick.id, primary.id], levels: ["High", "Low"], final: "Low", restored: [restoredFrame(primary, null)] },
])("selects the requested thinking level after the mode, sends with it and puts the account's level back when $scenario", async ({ options, choices, levels, final, restored }) => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, ...options });
  await runPage(page.state);
  // A request that changed the picker puts the account's choice back in a cleanup tab.
  const cleanup = choices.length > 0 || levels.length > 0;
  const shown = (options.checkedMode ?? primary).id;
  expect({ ...page.trace, menuClicks: undefined, levels: page.thinking.choices, sent: page.thinking.sent, final: page.thinking.selected[quick.id] }).toEqual({
    opened: cleanup ? ["tab-1", "tab-2"] : ["tab-1"], closed: cleanup ? ["tab-2 " + shown, "tab-1 " + shown] : ["tab-1 " + shown],
    frames: [listedReply("answer", quick, quickLevels), ...restored],
    fills: [quick.id], sends: [quick.id], choices: [...choices], menuClicks: undefined, levels: [...levels], sent: ["High"], final,
  });
});

test.each([
  { scenario: "the user chooses another mode", afterLevelRestore: { mode: carbon.id }, final: carbon.id, restored: [restoredFrame(carbon, null)] },
  { scenario: "the tab changes account", afterLevelRestore: { account: "other@example.org" }, final: quick.id, restored: [] },
])("keeps the current mode when $scenario during level restoration", async ({ afterLevelRestore, final, restored }) => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, afterLevelRestore });
  await runPage(page.state);
  expect({ closed: page.trace.closed, choices: page.trace.choices, frames: page.trace.frames, levels: page.thinking.choices })
    .toEqual({ closed: ["tab-2 " + final, "tab-1 " + final], choices: [quick.id], frames: [listedReply("answer", quick, quickLevels), ...restored], levels: ["High", "Low"] });
});

// The read after restoration reports, in the cleanup tab's bound root document,
// the picker as restoration left it: the account's mode and that mode's selected level.
test.each([
  { scenario: "changed the mode and its level", options: { checkedMode: carbon, levels: { [quick.id]: quickLevels, [carbon.id]: quickLevels }, level: "Medium" }, own: { [carbon.id]: "High" }, frame: restoredFrame(carbon, "High"), closed: carbon.id },
  { scenario: "changed only the level", options: { checkedMode: quick, level: "Medium" }, own: {}, frame: restoredFrame(quick, "Medium"), closed: quick.id },
])("reports the account's restored mode and level after a request that $scenario", async ({ options, own, frame, closed }) => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, ...options });
  Object.assign(page.thinking.selected, own);
  await runPage(page.state);
  expect({ frames: page.trace.frames, closed: page.trace.closed, sent: page.thinking.sent, level: page.thinking.selected[quick.id] }).toEqual({
    frames: [listedReply("answer", quick, quickLevels), frame], closed: ["tab-2 " + closed, "tab-1 " + closed], sent: ["High"], level: "Medium",
  });
});

test("reports a restored mode whose level submenu cannot be read with a null level that was not read", async () => {
  const page = pickerPage({ webModel: quick, checkedMode: carbon, levels: { [quick.id]: quickLevels, [carbon.id]: quickLevels }, submenu: false });
  await runPage(page.state);
  expect({ frames: page.trace.frames, closed: page.trace.closed }).toEqual({
    frames: [listedReply("answer"), restoredFrame(carbon, null, false)], closed: ["tab-2 " + carbon.id, "tab-1 " + carbon.id],
  });
});

test("prints no restoration frame for a request that changed nothing in the picker", async () => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, checkedMode: quick, level: "High" });
  await runPage(page.state);
  expect({ frames: page.trace.frames, choices: page.trace.choices, levels: page.thinking.choices })
    .toEqual({ frames: [listedReply("answer", quick, quickLevels)], choices: [], levels: [] });
});

// The final read carries the restoration's address and account checks, in the
// cleanup tab's bound root document.
test.each(["nothing", "account", "chat", "reload"] as const)("reports the restored picker only while the cleanup tab shows its bound root and the account (changed before the final read: %s)", async change => {
  let changed = false;
  const page = historyPage({
    fresh: true, initialMode: quick, webModel: { ...quick, thinking: "High" },
    onPickerOpen(tab) {
      // The level is put back; the next opening is the final read.
      if (changed || tab !== "tab-2" || page.thinking.choices.length !== 2) return;
      changed = true;
      const cleanup = page.tabs.get("tab-2")!.view;
      if (change === "account") cleanup.email = "second@example.org";
      if (change === "chat") cleanup.href = savedRoot + "/another-chat";
      if (change === "reload") page.reloadDocument("tab-2");
    },
  });
  await runPage(page.state);
  expect(changed).toBe(true);
  const reply = JSON.parse(page.trace.frames[0]!.slice("GEMINATION_REPLY/1 ".length));
  expect({ text: reply.text, frames: page.trace.frames.slice(1), sends: page.trace.sends, levels: page.thinking.choices, level: page.thinking.selected[quick.id] }).toEqual({
    text: "new answer", frames: change === "nothing" ? [restoredFrame(quick, "Low")] : [], sends: [quick.id], levels: ["High", "Low"], level: "Low",
  });
});

test.each([
  { scenario: "the account changes during the mode read", pickerChange: { during: "mode read", account: "other@example.org" }, thinking: false, finalMode: quick.id, finalLevel: "Low", restored: [] },
  { scenario: "the address changes while reopening the mode picker", pickerChange: { during: "mode reopen", href: "https://gemini.google.com/u/2/app" }, thinking: false, finalMode: quick.id, finalLevel: "Low", restored: [] },
  { scenario: "the user changes mode while reopening the mode picker", pickerChange: { during: "mode reopen", mode: carbon.id }, thinking: false, finalMode: carbon.id, finalLevel: "Low", restored: [restoredFrame(carbon, "Low")] },
  { scenario: "the account changes during the reopened level read", pickerChange: { during: "reopened level read", account: "other@example.org" }, thinking: true, finalMode: quick.id, finalLevel: "High", restored: [] },
  { scenario: "the address changes during the reopened level read", pickerChange: { during: "reopened level read", href: "https://gemini.google.com/u/2/app" }, thinking: true, finalMode: quick.id, finalLevel: "High", restored: [] },
  { scenario: "the user changes mode during the reopened level read", pickerChange: { during: "reopened level read", mode: carbon.id }, thinking: true, finalMode: carbon.id, finalLevel: "High", restored: [restoredFrame(carbon, "Low")] },
  { scenario: "the user changes level during the reopened level read", pickerChange: { during: "reopened level read", level: "Medium" }, thinking: true, finalMode: primary.id, finalLevel: "Medium", restored: [restoredFrame(primary, null)] },
] as const)("avoids stale restoration when $scenario", async ({ pickerChange, thinking, finalMode, finalLevel, restored }) => {
  const page = pickerPage({
    webModel: thinking ? { ...quick, thinking: "High" } : quick, pickerChange,
    levels: { [quick.id]: quickLevels, [carbon.id]: quickLevels },
  });
  await runPage(page.state);
  expect({
    opened: page.trace.opened, closed: page.trace.closed, sends: page.trace.sends, frames: page.trace.frames,
    choices: page.trace.choices, levels: page.thinking.choices, finalLevel: page.thinking.selected[quick.id],
  }).toEqual({
    opened: ["tab-1", "tab-2"], closed: ["tab-2 " + finalMode, "tab-1 " + finalMode], sends: [quick.id], frames: [listedReply("answer", quick, quickLevels), ...restored],
    choices: finalMode === primary.id ? [quick.id, primary.id] : [quick.id], levels: thinking ? ["High"] : [], finalLevel,
  });
});

// Each picker read, mode choice and level choice opens the picker once, and so
// does the read that reports a restored picker.
test.each([
  { scenario: "a level the mode does not show", webModel: { ...quick, thinking: "Extended" }, options: {}, choices: [quick.id, primary.id], levels: [], menuClicks: 6 },
  { scenario: "a mode without thinking levels", webModel: { ...primary, thinking: "Low" }, options: {}, choices: [], levels: [], menuClicks: 1 },
  { scenario: "a level submenu that does not open", webModel: { ...quick, thinking: "High" }, options: { submenu: false }, choices: [quick.id, primary.id], levels: [], menuClicks: 6 },
  { scenario: "a level that does not stay selected", webModel: { ...quick, thinking: "High" }, options: { stickyLevel: true }, choices: [quick.id, primary.id], levels: ["High"], menuClicks: 8 },
  { scenario: "a level row naming its submenu by a quoted ID", webModel: { ...quick, thinking: "High" }, options: { menuId: 'menu"]' }, choices: [quick.id, primary.id], levels: [], menuClicks: 6 },
])("fails closed with web_model_mismatch and sends nothing for $scenario", async ({ webModel, options, choices, levels, menuClicks }) => {
  const page = pickerPage({ webModel, ...options });
  await expect(runPage(page.state)).rejects.toThrow("web_model_mismatch");
  expect({ opened: page.trace.opened, closed: page.trace.closed, sends: page.trace.sends, choices: page.trace.choices, menuClicks: page.trace.menuClicks, levels: page.thinking.choices, final: page.thinking.selected[quick.id] })
    .toEqual({ opened: ["tab-1"], closed: ["tab-1 " + primary.id], sends: [], choices: [...choices], menuClicks, levels: [...levels], final: "Low" });
});

test.each([false, true])("restores the requested mode and level after a resend (user changed modes %p)", async changed => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, answers: [undefined, "second chat"] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  if (changed) page.changeSelection({ mode: carbon.id });
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ opened: page.trace.opened, closed: page.trace.closed, frames: page.trace.frames, choices: page.trace.choices, levels: page.thinking.choices, sent: page.thinking.sent, final: page.thinking.selected[quick.id] }).toEqual({
    opened: ["tab-1", "tab-2", "tab-3"],
    closed: ["tab-3 " + (changed ? carbon.id : primary.id), "tab-2 " + (changed ? carbon.id : primary.id), "tab-1 " + (changed ? carbon.id : primary.id)],
    frames: ["GEMINATION_RESEND/1", listedReply("second chat", quick, quickLevels), restoredFrame(changed ? carbon : primary, null)],
    choices: changed ? [quick.id, quick.id, carbon.id] : [quick.id, primary.id], levels: ["High", "Low"], sent: ["High", "High"], final: "Low",
  });
});

// The account's choice goes back in a cleanup tab, which is one more page load
// but not one of the request's chat tabs that the submit frame counts.
test.each([
  { replacementFails: "first progress check", navigations: 1, error: "stalled progress is unavailable", closed: ["tab-2", "tab-1"] },
  { replacementFails: "openTab", navigations: 1, error: "replacement did not open", closed: ["tab-2", "tab-1"] },
  { replacementFails: "second progress check", navigations: 2, error: "stalled progress is unavailable", closed: ["tab-3", "tab-2", "tab-1"] },
] as const)("restores the stalled tab and preserves the replacement failure at $replacementFails", async ({ replacementFails, navigations, error, closed }) => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, answers: [undefined], replacementFails, closeFails: true });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.trace.frames).toEqual(["GEMINATION_RESEND/1"]);

  await expect(submitPage(page.state)).rejects.toThrow(error);
  expect({ navigations: page.state.gemination!.navigations, closed: page.trace.closed, sends: page.trace.sends, level: page.thinking.selected[quick.id] }).toEqual({
    navigations, closed: closed.map(tab => tab + " " + primary.id), sends: [quick.id], level: "Low",
  });
});

test.each([
  { scenario: "the replacement editor fails" },
  { scenario: "Google blocks the replacement", replacementHrefOnFill: sorryPage, error: "google_sorry" },
  { scenario: "the replacement shows another account", replacementHrefOnFill: "https://gemini.google.com/u/2/app", error: "account_mismatch" },
  { scenario: "the replacement account label changes at the same URL", replacementAccountOnFill: "other@example.org", error: "account_mismatch" },
])("handles a late first reply when $scenario during the fill", async ({ replacementHrefOnFill, replacementAccountOnFill, error }) => {
  const page = pickerPage({
    webModel: { ...quick, thinking: "High" }, answers: [undefined],
    replacementHrefOnFill,
    replacementAccountOnFill,
    onFill: tab => {
      if (tab !== "tab-2") return;
      page.startFirst("the first reply arrived");
      throw new Error("replacement editor did not accept fill");
    },
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();

  if (error) {
    await expect(submitPage(page.state)).rejects.toThrow(error);
    // After Google's refusal no cleanup tab opens, so nothing is put back.
    expect({ frames: page.trace.frames, sends: page.trace.sends })
      .toEqual({ frames: ["GEMINATION_RESEND/1", ...(error === "google_sorry" ? [] : [restoredFrame(primary, null)])], sends: [quick.id] });
    return;
  }

  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect({ frames: page.trace.frames, sends: page.trace.sends, closed: page.trace.closed, level: page.thinking.selected[quick.id] }).toEqual({
    frames: ["GEMINATION_RESEND/1", listedReply("the first reply arrived", quick, quickLevels), restoredFrame(primary, null)],
    sends: [quick.id], closed: ["tab-2 " + quick.id, "tab-3 " + primary.id, "tab-1 " + primary.id], level: "Low",
  });
});

test.each([false, true])("keeps a first reply that starts during replacement picker verification (picker fails %p)", async pickerFails => {
  let replacementFilled = false;
  const page = pickerPage({
    webModel: quick, answers: [undefined, "replacement reply"],
    onFill(tab) { replacementFilled = tab === "tab-2"; },
    onPickerOpen(tab) {
      if (tab !== "tab-2" || !replacementFilled) return;
      replacementFilled = false;
      page.startFirst("original reply");
      if (pickerFails) page.changeSelection({ mode: carbon.id });
    },
  });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();

  const [result] = await Promise.allSettled([submitPage(page.state)]);
  expect(result).toEqual({ status: "fulfilled", value: undefined });
  await page.state.gemination!.finish();
  expect({ sends: page.trace.sends, frames: page.trace.frames, closed: page.trace.closed }).toEqual({
    sends: [quick.id], frames: ["GEMINATION_RESEND/1", listedReply("original reply", quick, quickLevels), ...(pickerFails ? [] : [restoredFrame(primary, null)])],
    closed: pickerFails ? ["tab-2 " + carbon.id, "tab-3 " + carbon.id, "tab-1 " + carbon.id] : ["tab-2 " + quick.id, "tab-3 " + primary.id, "tab-1 " + primary.id],
  });
});

// A shared cooldown opens no cleanup tab: the stalled fresh chat closes and the
// account keeps the request's choices.
test("leaves the requested picker changes in place when a cooldown closes a stalled fresh chat", async () => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" }, answers: [undefined] });
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  await page.state.gemination!.finish();
  expect(page.trace.frames).toEqual(["GEMINATION_RESEND/1"]);

  await expect(page.state.gemination!.finish(true)).rejects.toThrow("google_sorry_cooldown");
  expect({ sends: page.trace.sends, opened: page.trace.opened, closed: page.trace.closed, level: page.thinking.selected[quick.id] }).toEqual({
    sends: [quick.id], opened: ["tab-1"], closed: ["tab-1 " + quick.id], level: "High",
  });
});

// Awaited directly: with expect().rejects, Bun 1.4 kept waiting on a
// never-settling promise past the test timeout, so a regressed close would
// hang the run instead of failing this test.
test("delivers the reply when the cleanup tab's close never settles", async () => {
  const page = pickerPage({ webModel: { ...quick, thinking: "High" } });
  page.hangClose("tab-2");
  const finished = await runPage(page.state).then(() => "settled", (error: unknown) => error);
  expect({ finished, frames: page.trace.frames, closed: page.trace.closed, level: page.thinking.selected[quick.id] }).toEqual({
    finished: "settled", frames: [listedReply("answer", quick, quickLevels), restoredFrame(primary, null)],
    closed: ["tab-2 " + primary.id, "tab-1 " + primary.id], level: "Low",
  });
});

// The cleanup tab's opening and the closes after the reply each end by the
// restoration deadline, a second before the driver's, so a verified reply
// settles the request when neither settles. A cleanup tab that arrives later
// gets no picker work and closes.
test("delivers the reply by the restoration deadline when the cleanup tab's opening and the request tab's close never settle", async () => {
  const page = historyPage({ fresh: true, webModel: quick });
  // The page's timers run only when the test fires them.
  const timers = new Map<number, { run: () => void; ms: number }>();
  let timerId = 0;
  page.state.setTimeout = (run: () => void, ms: number) => { timers.set(++timerId, { run, ms }); return timerId; };
  page.state.clearTimeout = (id: number) => { timers.delete(id); };
  // Fires the only pending timer once it ends by the restoration deadline.
  const fireBound = () => {
    expect(timers.size).toBe(1);
    const [id, timer] = [...timers][0]!;
    expect(page.elapsed() + timer.ms).toBeLessThanOrEqual(114_000);
    timers.delete(id);
    page.advance(timer.ms);
    timer.run();
  };
  const opening = Promise.withResolvers<void>();
  const arrival = Promise.withResolvers<void>();
  const closing = { "tab-1": Promise.withResolvers<void>(), "tab-2": Promise.withResolvers<void>() };
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  page.state.openTab = (url: string) => {
    if (!page.trace.opened.length) return openTab(url);
    opening.resolve();
    return arrival.promise.then(() => openTab(url));
  };
  const closeTab = page.state.closeTab as (tab: { id: string }) => unknown;
  page.state.closeTab = (tab: { id: string }) => {
    const closed = closeTab(tab);
    closing[tab.id as keyof typeof closing]?.resolve();
    return closed;
  };
  page.hangClose("tab-1");
  await pageScript.runInNewContext(page.state);
  await submitPage(page.state);
  // The reply completes half a second before its deadline, so the cleanup
  // tab's opening may run until the restoration deadline.
  page.advance(98_500);
  const finished = page.state.gemination!.finish().then(() => "settled", (error: unknown) => error);
  await opening.promise;
  fireBound();
  await closing["tab-1"].promise;
  fireBound();
  expect(await finished).toBe("settled");
  arrival.resolve();
  await closing["tab-2"].promise;
  expect({ frames: page.trace.frames.map(frame => frame.split(" ", 1)[0]), clickedIn: page.clickedIn, opened: page.trace.opened, closed: page.trace.closed })
    .toEqual({ frames: ["GEMINATION_REPLY/1"], clickedIn: ["tab-1"], opened: ["tab-1", "tab-2"], closed: ["tab-1 " + quick.id, "tab-2 " + quick.id] });
});

// A stand-in for `aside mcp`: an MCP stdio server whose repl tool answers each
// call with the result that handleRepl(code, profile, call) returns. The mock is
// bundled with the MCP SDK because the Windows mock CLI dispatcher, a compiled
// executable, cannot load the SDK from node_modules at run time.
async function makeMockAside(dir: string, handleRepl: string): Promise<string> {
  const sdk = (path: string) => JSON.stringify(Bun.resolveSync("@modelcontextprotocol/sdk/" + path, import.meta.dir));
  const entry = join(dir, "aside-entry.mjs");
  writeFileSync(entry, `
    import { Server } from ${sdk("server/index.js")};
    import { StdioServerTransport } from ${sdk("server/stdio.js")};
    import { CallToolRequestSchema } from ${sdk("types.js")};
    if (process.argv.slice(2).join(" ") !== "mcp --host local --profile profile-a"
        || process.env.GEMINATION_PROVIDER_ADMIN_TOKEN || process.env.API_KEY) process.exit(14);
    const handleRepl = ${handleRepl};
    const server = new Server({ name: "aside", version: "0" }, { capabilities: { tools: {} } });
    let call = 0;
    server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
      handleRepl(params.arguments.code, params.arguments.profile_id, call++));
    process.stdin.on("end", () => process.exit(0));
    await server.connect(new StdioServerTransport());
  `);
  const [output] = (await Bun.build({ entrypoints: [entry], target: "bun" })).outputs;
  return makeMockCli(dir, "aside", await output!.text());
}

async function runDriver(aside: string, prompt: string, allowResend = true, options: Record<string, unknown> = {}) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/aside-driver.ts")], {
    stdin: new Blob([JSON.stringify({ prompt, allowResend, minSendIntervalMs: 0, cooldownPath: join(dirname(aside), "network"), ...options })]), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GEMINATION_ASIDE_BIN: aside, GEMINATION_ASIDE_PROFILE: "profile-a", GEMINATION_GOOGLE_ACCOUNT: email, GEMINATION_PROVIDER_ADMIN_TOKEN: "private-fixture", API_KEY: "private-fixture" },
  });
  const [raw, error, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { raw, error: error.trim(), code };
}

// Starts the driver and a mock Aside process, like the driver tests below.
test("rereads shared cooldown after delayed picker verification and before dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-picker-cooldown-"));
  const cooldownPath = join(dir, "network");
  try {
    const aside = await makeMockAside(dir, `async (code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (call === 0) return text("GEMINATION_SUBMIT/1 1");
      if (call === 1) return text("GEMINATION_WAIT_FOR_SEND/1\\nGEMINATION_CONTINUE/1\\nGEMINATION_SUBMIT/1 1");
      if (call === 2) {
        await Bun.write(${JSON.stringify(cooldownPath)}, '{"until":"2099-12-31T23:59:59Z"}');
        return text("GEMINATION_RECHECK_COOLDOWN/1\\nGEMINATION_CONTINUE/1\\nGEMINATION_SUBMIT/1 1");
      }
      if (call === 3 && /gemination\\.submit\\(true, \\d+\\)/.test(code)) return text("GEMINATION_SUBMIT/1 1 google_sorry_cooldown");
      return text("GEMINATION_SUBMIT/1 1 unexpected_call");
    }`);
    expect(await runDriver(aside, "fixture", true, { cooldownPath, webModel: quick })).toEqual({
      raw: "", error: "navigations=1\ngoogle_sorry_cooldown", code: 76,
    });
  } finally {
    await removeMockCliDir(dir);
  }
}, 12_000);

test.each([
  { disconnect: false, refused: false }, { disconnect: true, refused: false }, { disconnect: true, refused: true },
])("closes the page on parent pipe EOF and recovers any observed Google refusal (disconnect $disconnect, refused $refused)", async ({ disconnect, refused }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-control-"));
  // A loopback connection synchronizes the disconnect. Unlike a directory watcher,
  // it holds no handle that keeps Windows from removing the directory afterwards.
  const ready = Promise.withResolvers<void>();
  const signal = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(socket) { socket.end(); ready.resolve(); }, data() {} } });
  const cancelled = join(dir, "cancelled");
  try {
    const aside = await makeMockAside(dir, `async code => {
      const result = text => ({ content: [{ type: "text", text }] });
      if (code.includes("await globalThis.gemination?.cancel();")) {
        require("node:fs").appendFileSync(${JSON.stringify(cancelled)}, "cancelled");
        return result(${JSON.stringify(refused ? "GEMINATION_COOLDOWN/1" : "")});
      }
      if (code === "await gemination.finish();") {
        await require("node:events").once(require("node:net").connect(${signal.port}, "127.0.0.1"), "connect");
        if (${disconnect}) return new Promise(() => {});
        return result('GEMINATION_REPLY/1 {"text":"finished"}');
      }
      return result("GEMINATION_SUBMIT/1 1");
    }`);
    const driver = Bun.spawn([process.execPath, join(import.meta.dir, "../src/aside-driver.ts")], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, GEMINATION_DRIVER_CONTROL: "stdin", GEMINATION_ASIDE_BIN: aside, GEMINATION_ASIDE_PROFILE: "profile-a", GEMINATION_GOOGLE_ACCOUNT: email },
    });
    // The connection synchronizes the disconnect. Bound a broken child that never exits.
    const timer = setTimeout(() => driver.kill(), 8_000);
    try {
      driver.stdin.write(JSON.stringify({ prompt: "fixture", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "network") }) + "\n");
      await driver.stdin.flush();
      if (disconnect) {
        await Promise.race([ready.promise, driver.exited.then(code => { throw new Error("driver exited before entering finish: " + code); })]);
        await driver.stdin.end();
      }
      const [code, stdout] = await Promise.all([driver.exited, new Response(driver.stdout).text()]);
      expect(code).toBe(disconnect ? (refused ? 75 : 1) : 0);
      if (disconnect) {
        expect(stdout).toBe("");
        expect(readFileSync(cancelled, "utf8")).toBe("cancelled");
      } else {
        expect(JSON.parse(stdout).text).toBe("finished");
        expect(existsSync(cancelled)).toBe(false);
      }
    } finally {
      clearTimeout(timer);
      driver.kill();
      await driver.exited;
    }
  } finally {
    signal.stop(true);
    await removeMockCliDir(dir);
  }
}, 12_000);

// The real page program handles the host's cancellation: a challenge Gemini
// shows at its own address while the host waits to retry Send still reaches
// the gateway as a refusal, also when the cancellation arrives after the
// request's restoration deadline, as it does at the driver's own timeout.
test.each([false, true])("reports Google's refusal when the client disconnects while the host waits for Send and Gemini shows a challenge (late %p)", async late => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-control-"));
  const waiting = Promise.withResolvers<void>();
  const signal = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(socket) { socket.end(); waiting.resolve(); }, data() {} } });
  const tracePath = join(dir, "page-trace.json");
  try {
    const aside = await makeMockAside(dir, `(() => {
      const { createContext, Script } = require("node:vm");
      const { writeFileSync } = require("node:fs");
      const email = ${JSON.stringify(email)};
      const pickerModes = ${JSON.stringify(pickerModes)};
      const [primary, quick] = pickerModes;
      const quickLevels = ${JSON.stringify(quickLevels)};
      const fakeNavigation = ${fakeNavigation.toString()};
      const chatTurns = ${chatTurns.toString()};
      const evaluateInPage = ${evaluateInPage.toString()};
      const pickerPage = ${pickerPage.toString()};
      // Gemini keeps its Send button unavailable.
      const page = pickerPage({ answers: [undefined], onComposerReady: () => false });
      const tabs = [];
      const openTab = page.state.openTab;
      page.state.openTab = url => {
        const tab = openTab(url);
        tabs.push(tab);
        return tab;
      };
      const context = createContext(page.state);
      let driverDeadline;
      return async code => {
        const start = page.trace.frames.length;
        const text = value => [{ type: "text", text: value }];
        if (code.startsWith("const request = ")) driverDeadline = JSON.parse(code.split("\\n", 1)[0].slice("const request = ".length, -1)).driverDeadline;
        if (code.includes("await globalThis.gemination?.cancel();")) {
          // By the time the host cancels, Gemini shows its challenge in place of the composer.
          for (const tab of tabs) tab.chat.challenge = true;
          // A late cancellation arrives once the driver's own deadline has come.
          if (${late}) page.advance(driverDeadline - page.elapsed());
        }
        try {
          await new Script("(async () => {\\n" + code + "\\n})()").runInContext(context);
          const frames = page.trace.frames.slice(start);
          // The host now waits before it retries Send.
          if (frames.includes("GEMINATION_WAIT_FOR_SEND/1")) {
            await require("node:events").once(require("node:net").connect(${signal.port}, "127.0.0.1"), "connect");
          }
          return { content: text(frames.join("\\n")) };
        } catch (error) {
          return { content: text("Error: " + error), isError: true };
        } finally {
          writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ sends: page.trace.sends, closed: page.trace.closed }));
        }
      };
    })()`);
    const driver = Bun.spawn([process.execPath, join(import.meta.dir, "../src/aside-driver.ts")], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, GEMINATION_DRIVER_CONTROL: "stdin", GEMINATION_ASIDE_BIN: aside, GEMINATION_ASIDE_PROFILE: "profile-a", GEMINATION_GOOGLE_ACCOUNT: email },
    });
    // The connection synchronizes the disconnect. Bound a broken child that never exits.
    const timer = setTimeout(() => driver.kill(), 8_000);
    try {
      driver.stdin.write(JSON.stringify({ prompt: "fixture", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "network") }) + "\n");
      await driver.stdin.flush();
      await Promise.race([waiting.promise, driver.exited.then(code => { throw new Error("driver exited before waiting for Send: " + code); })]);
      await driver.stdin.end();
      const [code, stdout, stderr] = await Promise.all([driver.exited, new Response(driver.stdout).text(), new Response(driver.stderr).text()]);
      expect({ code, stdout, refusal: stderr.trim().split("\n").at(-1) }).toEqual({ code: 75, stdout: "", refusal: "google_sorry" });
      expect(JSON.parse(readFileSync(tracePath, "utf8"))).toEqual({ sends: [], closed: ["tab-1 " + primary.id] });
    } finally {
      clearTimeout(timer);
      driver.kill();
      await driver.exited;
    }
  } finally {
    signal.stop(true);
    await removeMockCliDir(dir);
  }
}, 12_000);

// A pending picker operation cannot use up cancel's window before its
// challenge check: the page reads its documents first.
test("reports Google's refusal when the client disconnects during a picker wait that a challenge replaced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-control-"));
  const waiting = Promise.withResolvers<void>();
  const signal = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(socket) { socket.end(); waiting.resolve(); }, data() {} } });
  const tracePath = join(dir, "page-trace.json");
  try {
    const aside = await makeMockAside(dir, `(() => {
      const { createContext, Script } = require("node:vm");
      const { writeFileSync } = require("node:fs");
      const email = ${JSON.stringify(email)};
      const pickerModes = ${JSON.stringify(pickerModes)};
      const [primary, quick] = pickerModes;
      const quickLevels = ${JSON.stringify(quickLevels)};
      const fakeNavigation = ${fakeNavigation.toString()};
      const chatTurns = ${chatTurns.toString()};
      const evaluateInPage = ${evaluateInPage.toString()};
      const pickerPage = ${pickerPage.toString()};
      const page = pickerPage({});
      const openTab = page.state.openTab;
      page.state.openTab = url => {
        const tab = openTab(url);
        const locator = tab.locator;
        tab.locator = selector => {
          const found = locator(selector);
          if (selector !== '[role="menuitemradio"][data-mode-id][aria-checked="true"]') return found;
          return { ...found, waitFor: ({ state, timeout }) => {
            if (state !== "visible") return found.waitFor({ state, timeout });
            // A challenge replaces the picker while the page waits for its
            // checked mode; the wait ends only at its own timeout.
            tab.chat.challenge = true;
            require("node:net").connect(${signal.port}, "127.0.0.1");
            return new Promise((_, reject) => setTimeout(() => reject(new Error("locator.waitFor: Timeout " + timeout + "ms exceeded.")), timeout));
          } };
        };
        return tab;
      };
      const context = createContext(page.state);
      return async code => {
        const start = page.trace.frames.length;
        const text = value => [{ type: "text", text: value }];
        try {
          await new Script("(async () => {\\n" + code + "\\n})()").runInContext(context);
          return { content: text(page.trace.frames.slice(start).join("\\n")) };
        } catch (error) {
          return { content: text("Error: " + error), isError: true };
        } finally {
          writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ sends: page.trace.sends }));
        }
      };
    })()`);
    const driver = Bun.spawn([process.execPath, join(import.meta.dir, "../src/aside-driver.ts")], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, GEMINATION_DRIVER_CONTROL: "stdin", GEMINATION_ASIDE_BIN: aside, GEMINATION_ASIDE_PROFILE: "profile-a", GEMINATION_GOOGLE_ACCOUNT: email },
    });
    // The connection synchronizes the disconnect. Bound a broken child that never exits.
    const timer = setTimeout(() => driver.kill(), 10_000);
    try {
      driver.stdin.write(JSON.stringify({ prompt: "fixture", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "network"), webModel: quick }) + "\n");
      await driver.stdin.flush();
      await Promise.race([waiting.promise, driver.exited.then(code => { throw new Error("driver exited before the picker wait: " + code); })]);
      await driver.stdin.end();
      const [code, stdout, stderr] = await Promise.all([driver.exited, new Response(driver.stdout).text(), new Response(driver.stderr).text()]);
      expect({ code, stdout, refusal: stderr.trim().split("\n").at(-1) }).toEqual({ code: 75, stdout: "", refusal: "google_sorry" });
      expect(JSON.parse(readFileSync(tracePath, "utf8"))).toEqual({ sends: [] });
    } finally {
      clearTimeout(timer);
      driver.kill();
      await driver.exited;
    }
  } finally {
    signal.stop(true);
    await removeMockCliDir(dir);
  }
}, 14_000);

// A saved-chat navigation that is in flight once cancellation starts is
// checked after it commits, so a challenge in the new document still reaches
// the host's cooldown report.
test("reports Google's refusal when the saved-chat navigation commits a challenge after the client disconnected", async () => {
  const page = historyPage();
  (page.state.request as Record<string, unknown>).continuationTabReuse = true;
  const savedHref = savedRoot + "/" + savedId;
  const opening = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  page.state.openTab = (url: string) => {
    const tab = openTab(url);
    if (url !== savedRoot) return tab;
    return { ...tab, navigate: async (next: string) => {
      if (next !== savedHref) throw new Error("unexpected saved-chat URL");
      opening.resolve();
      await opened.promise;
      page.view.href = next;
      page.view.challenge = true;
    }, evaluate(read: unknown, input?: unknown, options?: EvaluateOptions) {
      if (typeof input === "string" && input.includes("recaptcha")) return {
        href: page.view.href,
        label: "Google Account: Example (" + email + ")",
        challenge: page.view.challenge,
      };
      return tab.evaluate(read, input, options);
    } };
  };
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  const prepared = api.prepare().catch((error: Error) => error.message);
  // The owned root tab is still navigating when the client disconnects.
  await opening.promise;
  const cancelled = api.cancel();
  opened.resolve();
  await cancelled;
  // The host's cleanup reports the cooldown when cancel returns with a latched refusal.
  expect({ googleSorry: api.googleSorry, closed: page.trace.closed }).toEqual({ googleSorry: true, closed: ["tab-1 " + primary.id] });
  expect({ prepared: await prepared, fills: page.trace.fills, sends: page.trace.sends }).toEqual({ prepared: "google_sorry", fills: [], sends: [] });
}, 12_000);

// A tab whose handle is still on its way when the client disconnects is
// waited for, read and closed by cancel itself before it returns, so a
// challenge it opened on reaches the host's cooldown report although nothing
// owned the tab when cancel began. Here the abandoned prepare can also latch
// the refusal in the same run of microtasks; the tab closed by the time
// cancel returns is what shows cancel handled it.
test("reports Google's refusal when the first tab opens with a challenge after the client disconnected", async () => {
  const page = historyPage({ fresh: true });
  const opening = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const openTab = page.state.openTab as (url: string) => FixtureTab;
  let opens = 0;
  page.state.openTab = async (url: string) => {
    if (opens++) return openTab(url);
    opening.resolve();
    await opened.promise;
    return openTab(url);
  };
  await pageScript.runInNewContext(page.state);
  const api = page.state.gemination!;
  const prepared = api.prepare().catch((error: Error) => error.message);
  // No tab is owned yet: the first one is still opening when the client disconnects.
  await opening.promise;
  const cancelled = api.cancel();
  page.view.challenge = true;
  opened.resolve();
  await cancelled;
  expect({ googleSorry: api.googleSorry, closed: page.trace.closed }).toEqual({ googleSorry: true, closed: ["tab-1 " + primary.id] });
  expect({ prepared: await prepared, fills: page.trace.fills, sends: page.trace.sends }).toEqual({ prepared: "google_sorry", fills: [], sends: [] });
}, 12_000);

// Once cancellation began, no tab starts opening: cancel may already have
// taken its inventory, so a replacement opened afterwards could escape it.
test("opens no replacement once cancellation began while the original's progress read was pending", async () => {
  const fixture = resendPage({ answers: [] });
  const openTab = fixture.state.openTab as (url: string) => { evaluate: (read: unknown, input?: { action?: string }, options?: EvaluateOptions) => unknown };
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdProgress = false;
  fixture.state.openTab = (url: string) => {
    const tab = openTab(url);
    if (fixture.opened.length !== 1) return tab;
    const evaluate = tab.evaluate;
    // The original's progress read arrives only after the test releases it.
    return { ...tab, evaluate: async (read: unknown, input?: { action?: string }, options?: EvaluateOptions) => {
      if (holdProgress && input?.action === "progress") {
        holdProgress = false;
        reading.resolve();
        await release.promise;
      }
      return evaluate(read, input, options);
    } };
  };
  await pageScript.runInNewContext(fixture.state);
  const page = fixture.state.gemination!;
  await submitPage(fixture.state);
  await page.finish();
  holdProgress = true;
  const prepared = page.prepare().catch((error: Error) => error.message);
  // The replacement's preparation is waiting for the original's progress when the client disconnects.
  await reading.promise;
  await page.cancel();
  release.resolve();
  expect({ prepared: await prepared, opened: fixture.opened, presses: fixture.presses }).toEqual({
    prepared: "browser_cancelled", opened: ["tab-1"], presses: ["tab-1"],
  });
});

test.each([
  { scenario: "filling the first chat", target: "tab-1", navigations: 1, lateReply: false },
  { scenario: "filling the replacement chat", target: "tab-2", navigations: 2, lateReply: false },
  { scenario: "filling the replacement chat as the first reply starts", target: "tab-2", navigations: 2, lateReply: true },
  { scenario: "verifying the first chat's picker after fill", target: "tab-1", navigations: 1, lateReply: false, duringPicker: true },
  { scenario: "verifying the replacement chat's picker after fill", target: "tab-2", navigations: 2, lateReply: false, duringPicker: true },
  { scenario: "checking the first legacy composer", target: "tab-1", navigations: 1, lateReply: false, duringReady: true },
  { scenario: "checking the replacement legacy composer", target: "tab-2", navigations: 2, lateReply: false, duringReady: true },
  { scenario: "checking the replacement legacy composer as the first reply starts", target: "tab-2", navigations: 2, lateReply: true, duringReady: true },
])("checks machine cooldown before dispatch when it starts while $scenario", async ({ target, navigations, lateReply, duringPicker, duringReady }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const cooldownPath = join(dir, "network");
  const tracePath = join(dir, "page-trace.json");
  try {
    // Execute the driver's real REPL calls against a persistent mock page.
    const aside = await makeMockAside(dir, `(() => {
      const { createContext, Script } = require("node:vm");
      const { writeFileSync } = require("node:fs");
      const email = ${JSON.stringify(email)};
      const pickerModes = ${JSON.stringify(pickerModes)};
      const [primary, quick] = pickerModes;
      const quickLevels = ${JSON.stringify(quickLevels)};
      const fakeNavigation = ${fakeNavigation.toString()};
      const chatTurns = ${chatTurns.toString()};
      const evaluateInPage = ${evaluateInPage.toString()};
      const pickerPage = ${pickerPage.toString()};
      let cooldownOnModeRead = false;
      let cooldownStarted = false;
      const startCooldown = () => {
        cooldownStarted = true;
        cooldownOnModeRead = false;
        writeFileSync(${JSON.stringify(cooldownPath)}, '{"until":"2099-12-31T23:59:59Z","code":"google_sorry"}');
        if (${lateReply}) page.startFirst("first chat");
      };
      const page = pickerPage({
        webModel: ${duringReady ? "undefined" : '{ ...quick, thinking: "High" }'}, answers: ${target === "tab-1" ? '["first chat"]' : '[undefined, "second chat"]'},
        onFill(tab) {
          if (${Boolean(duringReady)} || tab !== ${JSON.stringify(target)}) return;
          if (${Boolean(duringPicker)}) cooldownOnModeRead = true;
          else startCooldown();
        },
        onModeRead() { if (cooldownOnModeRead) startCooldown(); },
        onComposerReady(tab) {
          if (${Boolean(duringReady)} && !cooldownStarted && tab === ${JSON.stringify(target)}) startCooldown();
        },
      });
      const context = createContext(page.state);
      return async code => {
        const start = page.trace.frames.length;
        const text = value => [{ type: "text", text: value }];
        try {
          await new Script("(async () => {\\n" + code + "\\n})()").runInContext(context);
          return { content: text(page.trace.frames.slice(start).join("\\n")) };
        } catch (error) {
          return { content: text("Error: " + error), isError: true };
        } finally {
          const { fills, sends, closed } = page.trace;
          writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ fills, sends, closed, level: page.thinking.selected[quick.id] }));
        }
      };
    })()`);
    const result = await runDriver(aside, "fixture", true, { cooldownPath, webModel: duringReady ? undefined : { ...quick, thinking: "High" } });
    const model = duringReady ? primary.id : quick.id;
    if (lateReply) {
      expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
        raw: { text: "first chat", sends: 1, lastSendAgeMs: expect.any(Number),
          ...(duringReady ? {} : { models: [primary, { ...quick, thinking: quickLevels }, carbon] }) },
        error: "navigations=2", code: 0,
      });
    } else {
      expect(result).toEqual({ raw: "", error: `navigations=${navigations}\ngoogle_sorry_cooldown`, code: 76 });
    }
    // A chat that sent before the shared cooldown opens no cleanup tab, so the
    // account keeps the request's mode and level.
    const kept = navigations === 2 && !duringReady;
    expect(JSON.parse(readFileSync(tracePath, "utf8"))).toEqual({
      fills: navigations === 1 ? [model] : [model, model], sends: navigations === 1 ? [] : [model], level: kept ? "High" : "Low",
      closed: navigations === 1 ? ["tab-1 " + primary.id] : ["tab-2 " + (lateReply || kept ? model : primary.id), "tab-1 " + (kept ? model : primary.id)],
    });
  } finally {
    await removeMockCliDir(dir);
  }
});

test("exits with Google's refusal observed while restoring the picker after a reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    // Execute the driver's real REPL calls against a persistent mock page.
    const aside = await makeMockAside(dir, `(() => {
      const { createContext, Script } = require("node:vm");
      const email = ${JSON.stringify(email)};
      const pickerModes = ${JSON.stringify(pickerModes)};
      const [primary, quick] = pickerModes;
      const quickLevels = ${JSON.stringify(quickLevels)};
      const fakeNavigation = ${fakeNavigation.toString()};
      const chatTurns = ${chatTurns.toString()};
      const evaluateInPage = ${evaluateInPage.toString()};
      const pickerPage = ${pickerPage.toString()};
      // Google answers the restoration read with its unusual-traffic page.
      const page = pickerPage({
        webModel: { ...quick, thinking: "High" },
        visiblePage: () => ({
          href: page.trace.frames.some(frame => frame.startsWith("GEMINATION_REPLY/1 ")) ? ${JSON.stringify(sorryPage)} : "https://gemini.google.com/u/1/app",
          email,
        }),
      });
      const context = createContext(page.state);
      return async code => {
        const start = page.trace.frames.length;
        const text = value => [{ type: "text", text: value }];
        try {
          await new Script("(async () => {\\n" + code + "\\n})()").runInContext(context);
          return { content: text(page.trace.frames.slice(start).join("\\n")) };
        } catch (error) {
          return { content: text("Error: " + error), isError: true };
        }
      };
    })()`);
    expect(await runDriver(aside, "fixture", true, { webModel: { ...quick, thinking: "High" } }))
      .toEqual({ raw: "", error: "navigations=1\ngoogle_sorry", code: 75 });
  } finally {
    await removeMockCliDir(dir);
  }
});

// The cleanup tab is not a chat tab: after a replacement fails and the
// account's choice goes back at the chat root, the submit frame still reports
// two tabs, so the driver exits with the replacement's own failure.
test("exits with a replacement's web_model_mismatch after putting the account's choice back at the chat root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const tracePath = join(dir, "page-trace.json");
  try {
    // Execute the driver's real REPL calls against a persistent mock page.
    const aside = await makeMockAside(dir, `(() => {
      const { createContext, Script } = require("node:vm");
      const { writeFileSync } = require("node:fs");
      const email = ${JSON.stringify(email)};
      const pickerModes = ${JSON.stringify(pickerModes)};
      const [primary, quick] = pickerModes;
      const quickLevels = ${JSON.stringify(quickLevels)};
      const fakeNavigation = ${fakeNavigation.toString()};
      const chatTurns = ${chatTurns.toString()};
      const evaluateInPage = ${evaluateInPage.toString()};
      const pickerPage = ${pickerPage.toString()};
      // The first chat keeps no trace of its prompt; the replacement's checked model gets a new label once filled.
      const page = pickerPage({
        webModel: { ...quick, thinking: "High" }, answers: [undefined],
        onFill(tab) { if (tab === "tab-2") page.changeSelection({ label: "Quick Pro" }); },
      });
      const context = createContext(page.state);
      return async code => {
        const start = page.trace.frames.length;
        const text = value => [{ type: "text", text: value }];
        try {
          await new Script("(async () => {\\n" + code + "\\n})()").runInContext(context);
          return { content: text(page.trace.frames.slice(start).join("\\n")) };
        } catch (error) {
          return { content: text("Error: " + error), isError: true };
        } finally {
          const { opened, sends, closed } = page.trace;
          writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ opened, sends, closed, level: page.thinking.selected[quick.id] }));
        }
      };
    })()`);
    expect(await runDriver(aside, "fixture", true, { webModel: { ...quick, thinking: "High" } }))
      .toEqual({ raw: "", error: "navigations=2\nweb_model_mismatch", code: 65 });
    expect(JSON.parse(readFileSync(tracePath, "utf8"))).toEqual({
      opened: ["tab-1", "tab-2", "tab-3"], sends: [quick.id],
      closed: ["tab-3 " + primary.id, "tab-2 " + primary.id, "tab-1 " + primary.id], level: "Low",
    });
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each([true, false])("writes only the verified return frame and sends quoted prompt data over stdin (allowResend %p)", async allowResend => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const prompt = 'Here are quotes, Unicode and a newline: "안녕"\n$HOME';
  // The host's cooldown read starts after this test does.
  const started = Date.now();
  try {
    // The first call declares the request and prepares its chat.
    const aside = await makeMockAside(dir, `(() => {
      let data;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (profile !== "profile-a") return { content: [{ type: "text", text: "Error: Error: wrong_profile" }], isError: true };
        if (call === 0 && code.startsWith("const request = ") && code.includes("if (!await gemination.prepare())")) {
          const line = code.split("\\n", 1)[0];
          data = JSON.parse(line.slice("const request = ".length, -1));
          return text("GEMINATION_SUBMIT/1 1");
        }
        // The host passes the moment its cooldown read goes stale, on the shared clock.
        const freshUntil = Number(code.match(/if \\(!await gemination\\.submit\\(false, (\\d+)\\)\\)/)?.[1]);
        if (call === 1 && freshUntil <= Date.now() + 1_000 && freshUntil >= ${started} + 1_000) return text("GEMINATION_SUBMIT/1 1");
        if (call === 2 && code === "await gemination.finish();") {
          return text("driver-log\\nGEMINATION_REPLY/1 " + JSON.stringify({ text: data.email + "\\n" + data.prompt + "\\n" + data.allowResend }) + "\\ncleanup");
        }
        return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      };
    })()`);
    const result = await runDriver(aside, prompt, allowResend);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.raw)).toEqual({ text: email + "\n" + prompt + "\n" + allowResend, sends: 1, lastSendAgeMs: expect.any(Number) });
    expect(result.error).toBe("navigations=1");
  } finally {
    await removeMockCliDir(dir);
  }
});

// The cooldown file is a FIFO, so its read cannot finish until this test writes
// the record; opening its write side resolves once the driver has opened it.
test.skipIf(process.platform === "win32")("starts the replacement's freshness second before the host reads the shared cooldown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const cooldownPath = join(dir, "network");
  try {
    expect(Bun.spawnSync(["mkfifo", cooldownPath]).exitCode).toBe(0);
    const aside = await makeMockAside(dir, `(() => {
      let freshUntil;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (call === 0) return text("GEMINATION_SUBMIT/1 1");
        if (call === 1) {
          freshUntil = Number(code.match(/gemination\\.submit\\(false, (\\d+)\\)/)?.[1]);
          return text("GEMINATION_SUBMIT/1 1");
        }
        return text("GEMINATION_REPLY/1 " + JSON.stringify({ text: String(freshUntil) }));
      };
    })()`);
    const running = runDriver(aside, "fixture", true, { cooldownPath });
    const writer = await open(cooldownPath, "w");
    const opened = Date.now();
    // The record is written on a later millisecond than the driver's open.
    while (Date.now() <= opened) { /* wait for the clock to advance */ }
    const written = Date.now();
    await writer.write('{"until":"2000-01-01T00:00:00Z"}');
    await writer.close();
    const result = await running;
    expect({ code: result.code, error: result.error }).toEqual({ code: 0, error: "navigations=1" });
    const freshUntil = Number(JSON.parse(result.raw).text);
    expect(freshUntil - 1_000).toBeLessThan(written);
  } finally {
    await removeMockCliDir(dir);
  }
});

test("submits again in a new chat when the page asks for a resend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = (value) => ({ content: [{ type: "text", text: value }] });
      const prepare = /if \\(!await gemination\\.prepare\\(\\)\\)/;
      const submit = /if \\(!await gemination\\.submit\\(false, \\d+\\)\\)/;
      const finish = /^await gemination\\.finish\\(\\);$/;
      const expected = [prepare, submit, finish, prepare, submit, finish];
      if (!expected[call]?.test(code)) return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      if (call === 2) return text("GEMINATION_RESEND/1");
      if (call === 5) return text('GEMINATION_REPLY/1 {"text":"second chat"}');
      return text(call < 2 ? "GEMINATION_SUBMIT/1 1" : "GEMINATION_SUBMIT/1 2");
    }`);
    const result = await runDriver(aside, "fixture");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.raw)).toEqual({ text: "second chat", sends: 2, lastSendAgeMs: expect.any(Number) });
    expect(result.error).toBe("navigations=2");
  } finally {
    await removeMockCliDir(dir);
  }
});

test("a protected session cannot request a second send from the host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (call === 0) return text("GEMINATION_SNAPSHOT/1\\nGEMINATION_SUBMIT/1 1");
      if (call === 1) return text("GEMINATION_SUBMIT/1 1");
      if (call === 2) return text("GEMINATION_RESEND/1");
      return text(code.includes(".cancel()") ? "" : "GEMINATION_SUBMIT/1 2");
    }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: "navigations=1\naside_scripts_blocked", code: 67 });
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each(["original", "regenerated"])('host checks the exact protected history bytes before a tool-result turn: %s', async variant => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const original = "first line\n  second line";
  const shown = variant === "original" ? original : original.replace("  ", " ");
  try {
    const frame = "GEMINATION_SNAPSHOT/1\nGEMINATION_HISTORY/1 " + JSON.stringify(shown) + "\nGEMINATION_CONTINUE/1\nGEMINATION_SUBMIT/1 2";
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (call === 0) return text(${JSON.stringify(frame)});
      if (call === 1 && code.includes("gemination.prepare(true)")) return text("GEMINATION_SUBMIT/1 2");
      if (call === 2 && code.includes("gemination.submit(false")) return text("GEMINATION_SUBMIT/1 2");
      return text('GEMINATION_REPLY/1 {"text":"accepted"}');
    }`);
    const result = await runDriver(aside, "tool result", false, { continuation: { id: "saved", turns: 1, replyHash: replyHash(original) } });
    if (variant === "regenerated") expect(result).toEqual({ raw: "", code: 66, error: "navigations=2\n" +
      'failure={"step":"verify_history","name":"Error","message":"conversation_mismatch","check":"history_hash"}\nconversation_mismatch' });
    else {
      expect(result.code).toBe(0);
      expect(JSON.parse(result.raw).text).toBe("accepted");
    }
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each([1, 2])("reports one send and %i navigations when the first reply starts before replacement", async expectedNavigations => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (call === 2) return text("GEMINATION_RESEND/1");
      if (call === 3) return text("GEMINATION_CONTINUE/1\\nGEMINATION_SUBMIT/1 ${expectedNavigations}");
      if (call === 4) return text('GEMINATION_REPLY/1 {"text":"first chat"}');
      return text("GEMINATION_SUBMIT/1 1");
    }`);
    const result = await runDriver(aside, "fixture");
    expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
      raw: { text: "first chat", sends: 1, lastSendAgeMs: expect.any(Number) }, error: `navigations=${expectedNavigations}`, code: 0,
    });
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each([
  { scenario: "a shared cooldown starts", record: '{"until":"2099-12-31T23:59:59.123456789Z","code":"google_sorry"}', blocked: true },
  { scenario: "a late first reply appears despite a shared cooldown", record: '{"until":"2099-12-31T23:59:59Z"}', blocked: true, lateReply: true },
  { scenario: "the shared record is unreadable", record: "{", blocked: true },
  { scenario: "the cooldown timestamp omits seconds", record: '{"until":"2001-01-01T00:00Z","code":"google_sorry"}', blocked: true },
  { scenario: "the expired record contains a non-string code", record: '{"until":"2001-01-01T00:00:00Z","code":123}', blocked: true },
  { scenario: "the expired record contains a null code", record: '{"until":"2001-01-01T00:00:00Z","code":null}', blocked: false },
  { scenario: "the shared cooldown expires", record: '{"until":"2001-01-01T00:00:00Z","code":"google_sorry"}', blocked: false },
  { scenario: "the nanosecond cooldown expires", record: '{"until":"2001-01-01T00:00:00.123456789Z","code":"google_sorry"}', blocked: false },
])("checks whether a resend is allowed when $scenario as the first chat stalls", async ({ record, blocked, lateReply }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const cooldownPath = join(dir, "network");
  try {
    const aside = await makeMockAside(dir, `async (code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (call === 2) {
        await Bun.write(${JSON.stringify(cooldownPath)}, ${JSON.stringify(record)});
        return text("GEMINATION_RESEND/1");
      }
      if (call === 3 && code === "await gemination.finish(true);") {
        return ${Boolean(lateReply)} ? text('GEMINATION_REPLY/1 {"text":"answer from tab-1"}')
          : { ...text("Error: Error: google_sorry_cooldown"), isError: true };
      }
      if (call === 5) return text('GEMINATION_REPLY/1 {"text":"answer from tab-2"}');
      return text(call < 2 ? "GEMINATION_SUBMIT/1 1" : "GEMINATION_SUBMIT/1 2");
    }`);
    const result = await runDriver(aside, "fixture", true, { cooldownPath });
    if (lateReply) {
      expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
        raw: { text: "answer from tab-1", sends: 1, lastSendAgeMs: expect.any(Number) }, error: "navigations=1", code: 0,
      });
    } else if (blocked) {
      expect(result).toEqual({ raw: "", error: "navigations=1\ngoogle_sorry_cooldown", code: 76 });
    } else {
      expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
        raw: { text: "answer from tab-2", sends: 2, lastSendAgeMs: expect.any(Number) }, error: "navigations=2", code: 0,
      });
    }
  } finally {
    await removeMockCliDir(dir);
  }
});

test("asks the page for one resend at most", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = (value) => ({ content: [{ type: "text", text: value }] });
      const prepare = /if \\(!await gemination\\.prepare\\(\\)\\)/;
      const submit = /if \\(!await gemination\\.submit\\(false, \\d+\\)\\)/;
      const finish = /^await gemination\\.finish\\(\\);$/;
      const expected = [prepare, submit, finish, prepare, submit, finish];
      if (!expected[call]?.test(code)) return { content: [{ type: "text", text: "Error: Error: unexpected_call" }], isError: true };
      return text(call === 2 || call === 5 ? "GEMINATION_RESEND/1" : call < 2 ? "GEMINATION_SUBMIT/1 1" : "GEMINATION_SUBMIT/1 2");
    }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: "navigations=2\nmissing_verified_browser_reply", code: 1 });
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each([
  { reason: "browser_timeout", code: 124 },
  { reason: "aside_scripts_blocked", code: 67 },
])("returns exit $code and no reply for $reason at finish", async ({ reason, code }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    // Aside reports the page's error as the first text of an error result.
    const aside = await makeMockAside(dir, `(code, profile, call) => call < 2
      ? { content: [{ type: "text", text: "GEMINATION_SUBMIT/1 1" }] }
      : { content: [{ type: "text", text: "Error: Error: ${reason}\\n    at <eval> (repl.js:1:1)" }, { type: "text", text: "opened" }], isError: true }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: `navigations=1\n${reason}`, code });
  } finally {
    await removeMockCliDir(dir);
  }
});

// Aside returns only the exception when a REPL call throws outside the submit
// step. Its first line is kept with browser_session_failed.
test("names the REPL error that ends a request as browser_session_failed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(code, profile, call) => call < 2
      ? { content: [{ type: "text", text: "GEMINATION_SUBMIT/1 1" }] }
      : { content: [{ type: "text", text: "Error: TypeError: reply.text is not a function\\n    at <eval> (repl.js:1:1)" }], isError: true }`);
    expect(await runDriver(aside, "fixture")).toEqual({
      raw: "", error: 'navigations=1\nfailure={"step":"repl","message":"Error: TypeError: reply.text is not a function"}\nbrowser_session_failed', code: 1,
    });
  } finally {
    await removeMockCliDir(dir);
  }
});

// After a conversation_mismatch the driver's cleanup reads, in the page's
// session, the step and the comparison that found another conversation. A
// comparison name outside the fixed vocabulary is left out.
test.each([
  { label: "a named comparison at finish", stage: "finish", mismatch: { step: "read_reply", check: "turn_replaced" } as const, named: true },
  { label: "a named comparison at submit", stage: "submit", mismatch: { step: "send", check: "composer_changed" } as const, named: true },
  { label: "a name outside the vocabulary", stage: "finish", mismatch: { step: "read_reply", check: "Turn Replaced" } as const, named: false },
  { label: "no comparison", stage: "finish", mismatch: undefined, named: false },
])("names the step and comparison behind conversation_mismatch: $label", async ({ stage, mismatch, named }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `async (code, profile, call) => {
      const text = value => ({ content: [{ type: "text", text: value }] });
      if (code.includes("gemination?.cancel()")) {
        const { Script } = await import("node:vm");
        const frames = [];
        await new Script("(async () => {\\n" + code + "\\n})()").runInNewContext({
          console: { log: line => frames.push(line) },
          gemination: { cancel() {}, googleSorry: false, mismatch: ${JSON.stringify(mismatch)} },
        });
        return text(frames.join("\\n"));
      }
      if (call === 0 || (call === 1 && ${JSON.stringify(stage)} === "finish")) return text("GEMINATION_SUBMIT/1 1");
      if (call === 1) return text("GEMINATION_SUBMIT/1 1 conversation_mismatch");
      return { content: [{ type: "text", text: "Error: Error: conversation_mismatch\\n    at <eval> (repl.js:1:1)" }], isError: true };
    }`);
    const failure = named ? `failure={"step":"${mismatch!.step}","name":"Error","message":"conversation_mismatch","check":"${mismatch!.check}"}\n` : "";
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", code: 66, error: "navigations=1\n" + failure + "conversation_mismatch" });
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each([
  { scenario: "account discovery finds no match", accountIds: [], openFails: false, navigations: 0, error: "account_unavailable", code: 1 },
  { scenario: "account discovery is ambiguous", accountIds: [1, 2], openFails: false, navigations: 0, error: "account_unavailable", code: 1 },
  { scenario: "openTab fails", accountIds: [1], openFails: true, navigations: 0, code: 1,
    error: 'failure={"step":"open_tab","name":"Error","message":"tab did not open"}\nbrowser_session_failed' },
  { scenario: "the opened tab shows unusual traffic", accountIds: [1], openFails: false, navigations: 1, error: "google_sorry", code: 75 },
])("reports observed navigations when $scenario", async ({ accountIds, openFails, navigations, error, code }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `async code => {
      const { Script } = await import("node:vm");
      const frames = [];
      const text = value => [{ type: "text", text: value }];
      try {
        await new Script("(async () => {\\n" + code + "\\n})()").runInNewContext({
          URL, setTimeout, clearTimeout,
          console: { log: line => frames.push(line) },
          googleAccounts: { list: () => ${JSON.stringify(accountIds)}.map(accountId => ({ email: ${JSON.stringify(email)}, accountId })) },
          openTab: () => {
            if (${openFails}) throw new Error("tab did not open");
            return { url: () => ${JSON.stringify(sorryPage)} };
          },
          snapshot: () => ({ tree: "", diff: "" }),
          closeTab: () => {},
        });
      } catch (error) {
        return { content: text("Error: " + error), isError: true };
      }
      return { content: text(frames.join("\\n")) };
    }`);
    expect(await runDriver(aside, "fixture")).toEqual({ raw: "", error: `navigations=${navigations}\n${error}`, code });
  } finally {
    await removeMockCliDir(dir);
  }
});

test("passes the requested web model to the page and reports the modes its picker listed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    // The page echoes its request options, so stdout shows what the driver sent.
    const aside = await makeMockAside(dir, `(() => {
      let data;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (call === 0) {
          data = JSON.parse(code.split("\\n", 1)[0].slice("const request = ".length, -1));
          return text("GEMINATION_SUBMIT/1 1");
        }
        if (call === 1) return text("GEMINATION_SUBMIT/1 1");
        return text("GEMINATION_REPLY/1 " + JSON.stringify({ text: JSON.stringify([data.webModel, data.listModels]), models: ${JSON.stringify([primary, { ...quick, thinking: ["Low", "High"] }])} }));
      };
    })()`);
    const result = await runDriver(aside, "fixture", true, { webModel: { ...quick, thinking: "High" }, listModels: true });
    expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
      raw: { text: JSON.stringify([{ ...quick, thinking: "High" }, true]), sends: 1, lastSendAgeMs: expect.any(Number), models: [primary, { ...quick, thinking: ["Low", "High"] }] },
      error: "navigations=1", code: 0,
    });
  } finally {
    await removeMockCliDir(dir);
  }
});

// Aside 2.0.2650 refuses a whole cell, string literals included, whose source
// matches this pattern. A prompt that quotes code must still reach the page
// unchanged, and the page program itself never matches. The request line
// carries no raw "(", "/" or line or paragraph separator, so no later page
// program text can complete a match that the prompt starts.
const asideModuleAccess = /\b(?:require|import)(?:(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n))*\(|^\s*import\s/m;
test.each([
  'Explain (await import("./x.js")) and require ("y").',
  "require /* a comment */ ('y') and import // a comment\n('z')",
  "line one\u2028import x from 'y'\u2029import z",
])("sends a prompt that Aside's module filter would refuse unchanged: %j", async prompt => {
  expect(asideModuleAccess.test(readAsideProgram())).toBe(false);
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(() => {
      let data;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (${asideModuleAccess}.test(code)) {
          return { content: [{ type: "text", text: "Error: Error: Error: External modules are not available in the REPL: no import or require." }], isError: true };
        }
        if (call === 0) {
          const line = code.split("\\n", 1)[0];
          if (/[(/\\u2028\\u2029]/.test(line)) return text("GEMINATION_SUBMIT/1 1 unescaped_request");
          data = JSON.parse(line.slice("const request = ".length, -1));
          return text("GEMINATION_SUBMIT/1 1");
        }
        if (call === 1) return text("GEMINATION_SUBMIT/1 1");
        return text("GEMINATION_REPLY/1 " + JSON.stringify({ text: data.prompt }));
      };
    })()`);
    const result = await runDriver(aside, prompt);
    expect({ ...result, raw: JSON.parse(result.raw || "null") }).toEqual({
      raw: { text: prompt, sends: 1, lastSendAgeMs: expect.any(Number) }, error: "navigations=1", code: 0,
    });
  } finally {
    await removeMockCliDir(dir);
  }
});

// Property for the module filter fix (#35): for any prompt built from code
// fragments, comments and the characters Aside's pattern looks for, the
// driver's first REPL cell never matches the pattern, the request line holds
// none of the characters that could start a match, and the page parses the
// prompt unchanged. #30's "("-only escape failed this on U+2028 and "/".
test("every generated prompt reaches the page unchanged and its cell passes Aside's module filter", async () => {
  const fragments = ["import", "require", "(", ")", "/*", "*/", "//", "\n", "\r\n", " ", "\t", "\u2028", "\u2029", "\"", "'", "\\", "`",
    "await import(\"./x.js\")", "require /* c */ ('y')", "import x from 'y'", "</script>", "\u0000", "é", "🙂", "\ud800", "x"];
  const prompts: string[] = [];
  for (let seed = 1; seed <= 300; seed++) {
    const random = seeded(seed);
    prompts.push(Array.from({ length: random.int(1, 12) }, () => random.pick(fragments)).join(""));
  }
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `(() => {
      let data;
      return (code, profile, call) => {
        const text = (value) => ({ content: [{ type: "text", text: value }] });
        if (${asideModuleAccess}.test(code)) return { content: [{ type: "text", text: "Error: Error: Error: External modules are not available in the REPL: no import or require." }], isError: true };
        if (call === 0) {
          const line = code.split("\\n", 1)[0];
          if (/[(/\\u2028\\u2029]/.test(line)) return text("GEMINATION_SUBMIT/1 1 unescaped_request");
          data = JSON.parse(line.slice("const request = ".length, -1));
          return text("GEMINATION_SUBMIT/1 1");
        }
        if (call === 1) return text("GEMINATION_SUBMIT/1 1");
        return text("GEMINATION_REPLY/1 " + JSON.stringify({ text: JSON.stringify(data.prompt) }));
      };
    })()`);
    // One driver run per prompt is slow, so the raw prompts travel as one,
    // joined by "~": no fragment holds it, and as a raw character that is
    // neither a word character nor a space it keeps each prompt's word
    // boundaries, so no match a prompt alone would give is lost.
    const result = await runDriver(aside, prompts.join("~"));
    expect({ code: result.code, error: result.error }).toEqual({ code: 0, error: "navigations=1" });
    expect(JSON.parse(JSON.parse(result.raw).text).split("~")).toEqual(prompts);
  } finally {
    await removeMockCliDir(dir);
  }
}, 30_000);

test("passes over the restoration report and writes only the verified reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    // finish prints the reply, then reports the picker it put back.
    const reply = { text: "answer", models: [primary, { ...quick, thinking: quickLevels }] };
    const aside = await makeMockAside(dir, `(code, profile, call) => {
      const text = (value) => ({ content: [{ type: "text", text: value }] });
      if (call < 2) return text("GEMINATION_SUBMIT/1 1");
      return text(${JSON.stringify(["GEMINATION_REPLY/1 " + JSON.stringify(reply), restoredFrame(primary, null)].join("\n"))});
    }`);
    const result = await runDriver(aside, "fixture", true, { webModel: { ...quick, thinking: "High" } });
    expect({ ...result, raw: JSON.parse(result.raw) }).toEqual({
      raw: { ...reply, sends: 1, lastSendAgeMs: expect.any(Number) }, error: "navigations=1", code: 0,
    });
  } finally {
    await removeMockCliDir(dir);
  }
});

test("exits 65 when the page cannot check the requested web model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `() => ({ content: [{ type: "text", text: "GEMINATION_SUBMIT/1 1 web_model_mismatch" }] })`);
    expect(await runDriver(aside, "fixture", true, { webModel: quick })).toEqual({ raw: "", error: "navigations=1\nweb_model_mismatch", code: 65 });
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each([
  { scenario: "a web model without a mode ID", options: { webModel: { label: "Quick" } } },
  { scenario: "a mode ID that is not one", options: { webModel: { id: "2222", label: "Quick" } } },
  { scenario: "a web model without a label", options: { webModel: { id: quick.id, label: "" } } },
  { scenario: "a blank thinking level", options: { webModel: { ...quick, thinking: "" } } },
  { scenario: "a list of thinking levels", options: { webModel: { ...quick, thinking: ["High"] } } },
  { scenario: "an unknown web model field", options: { webModel: { ...quick, level: "High" } } },
])("refuses $scenario before starting Aside", async ({ options }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const aside = await makeMockAside(dir, `() => { process.exit(13); }`);
    expect(await runDriver(aside, "fixture", true, options)).toEqual({ raw: "", error: "browser_driver_failed", code: 1 });
  } finally {
    await removeMockCliDir(dir);
  }
});

test.each([
  { scenario: "a mode ID that is not one", models: [{ id: "zz", label: "Quick" }] },
  { scenario: "a blank thinking level", models: [{ ...quick, thinking: ["Low", ""] }] },
  { scenario: "a single thinking level", models: [{ ...quick, thinking: "Low" }] },
  { scenario: "an unknown mode field", models: [{ ...quick, selected: "Low" }] },
])("refuses a listed mode the reply frame does not describe for $scenario", async ({ models }) => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  try {
    const frame = "GEMINATION_REPLY/1 " + JSON.stringify({ text: "answer", models });
    const aside = await makeMockAside(dir, `(code, profile, call) => ({ content: [{ type: "text", text: call === 2 ? ${JSON.stringify(frame)} : "GEMINATION_SUBMIT/1 1" }] })`);
    expect(await runDriver(aside, "fixture", true, { listModels: true })).toEqual({ raw: "", error: "navigations=1\nbrowser_driver_failed", code: 1 });
  } finally {
    await removeMockCliDir(dir);
  }
});
