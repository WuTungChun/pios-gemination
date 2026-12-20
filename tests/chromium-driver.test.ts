import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CdpPipe } from "../src/cdp-pipe.ts";
import { ChromiumSession } from "../src/chromium-driver.ts";
import { ChromiumTab } from "../src/cdp-tab.ts";
import { family, findChromium } from "../src/chromium-settings.ts";
import { runDriver } from "../src/page-driver.ts";
import { pipeShowing } from "./helpers/fake-cdp-pipe.ts";
import { removeMockCliDir } from "./helpers/mock-cli.ts";

const html = await Bun.file(join(import.meta.dir, "fixtures/chromium-chat.html")).text();
const nativePage = (mode: string) => html.replace('<html lang="en">', '<html lang="en" data-fixture-mode="' + mode + '">');
const second = { id: "2222222222222222", label: "Second" };
const first = { id: "1111111111111111", label: "First" };
const email = "fixture@example.test";
type Screen = "chat" | "other account" | "sorry" | "captcha" | "verification" | "signed out" | "korean-labelledby-rerender" | "plain-account-link"
  | "native" | "native-overlap" | "native-late" | "native-mismatch" | "native-ambiguous" | "native-disabled" | "native-aria-disabled"
  | "native-wrong-question" | "native-foreign-response" | "native-stale" | "native-text" | "native-prevent" | "native-replace" | "native-flatten" | "native-hydrate"
  | "saved-other-account";

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function fixtureLaunch(binary: string, dir: string, headless: boolean) {
  let executable = binary;
  if (process.platform === "darwin") {
    // A disposable offline profile must not prompt for the user's macOS
    // keychain. This flag is never used by the real login or gateway process.
    executable = join(dir, "fixture-browser");
    writeFileSync(executable, `#!/bin/sh\nexec ${shellQuote(binary)} --use-mock-keychain '--host-resolver-rules=MAP * ~NOTFOUND' "$@"\n`, { mode: 0o700 });
  }
  return { executable, profileDir: join(dir, "profile"), headless, requireOwned: false };
}

// Cut a waiting submit as soon as its frame appears, so a control that never
// becomes actionable is tested without the driver's full timeout.
function stopOnWait(session: ChromiumSession, timeoutMs = 15_000) {
  const abort = new AbortController();
  let waited = false;
  const repl = session.repl.bind(session);
  session.repl = async (code, options) => {
    const lines = await repl(code, options);
    if (lines.includes("GEMINATION_WAIT_FOR_SEND/1")) { waited = true; abort.abort(); }
    return lines;
  };
  return { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]), waited: () => waited };
}

async function expectUnsentControl(launch: { executable: string; profileDir: string; headless: boolean; requireOwned: boolean }, dir: string, screen: Screen) {
  using fixture = interceptLocalPages(screen);
  const session = new ChromiumSession(launch, email);
  const stop = stopOnWait(session);
  let failed = false, error: unknown;
  try {
    await runDriver({ prompt: "control prompt", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") }, stop.signal, session);
  } catch (caught) { failed = true; error = caught; }
  expect(failed).toBe(true);
  if (screen === "native-mismatch" || screen === "native-stale") expect(error).toMatchObject({ message: "conversation_mismatch" });
  else expect(stop.waited()).toBe(true);
  expect(fixture.events.includes("fixture filled")).toBe(screen !== "native-stale");
  expect(fixture.events.filter(event => event === "fixture click" || event.startsWith("fixture send ") || event.startsWith("fixture settle "))).toEqual([]);
}

// Fulfill *every* page request locally before DNS/TLS, including redirects
// and subresources. No test origin/extra flags can be selected by a gateway.
function interceptLocalPages(screen: Screen = "chat", viewport?: { width: number; height: number }) {
  const events: string[] = [];
  let activeScreen = screen;
  const configuredTabs = new WeakSet<ChromiumTab>();
  const pageBodies = new WeakMap<ChromiumTab, string>();
  const navigate = ChromiumTab.prototype.navigate;
  const intercept = spyOn(ChromiumTab.prototype, "navigate").mockImplementation(async function(this: ChromiumTab, url) {
    const tab = this;
    const pageScreen = activeScreen === "saved-other-account"
      ? new URL(url).pathname.endsWith("/fixture-chat") ? "other account" : "chat"
      : activeScreen;
    const nativeMode = pageScreen === "native" ? "normal" : pageScreen.startsWith("native-") ? pageScreen.slice("native-".length) : undefined;
    const body = nativeMode !== undefined ? nativePage(nativeMode)
      : pageScreen === "other account" ? html.replace(email, "wrong@example.test")
      : pageScreen === "captcha" ? html.replace('<div id="turns">', '<form id="captcha-form">Verify</form><div id="turns">')
      : pageScreen === "signed out" ? '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>'
      : pageScreen === "plain-account-link" ? html.replace(
          `<a class="mavatar-footer-left" aria-label="Google Account: Fixture (${email})" href="https://accounts.google.com/">Fixture account</a>`,
          `<div id="gb" hidden><a role="button" aria-label="Other (other@example.org)" href="https://accounts.google.com/SignOutOptions">Account</a></div>
           <a id="footer" href="https://accounts.google.com/SignOutOptions" aria-labelledby="name tier"
              style="position:fixed;left:0;bottom:0;width:232px;height:37px"><span id="name">Google 계정: Fixture (${email})</span><span id="tier">Ultra</span></a>
           <script>
             const box = s => { const el = document.querySelector(s); return el.offsetWidth + 'x' + el.offsetHeight; };
             console.log('fixture viewport ' + innerWidth + 'x' + innerHeight + ' header ' + box('#gb a') + ' link ' + box('#footer'));
           </script>`,
        )
      : pageScreen === "korean-labelledby-rerender" ? html
        .replace(
          `<a class="mavatar-footer-left" aria-label="Google Account: Fixture (${email})" href="https://accounts.google.com/">Fixture account</a>`,
          `<a class="mavatar-footer-left" aria-label="Google 계정" aria-labelledby="ogb-name ogb-tier" href="https://accounts.google.com/">Account</a><span id="ogb-name">Google 계정: Fixture (${email})</span><span id="ogb-tier">Ultra</span>`,
        )
        .replace(
          "if (fresh) window.history.pushState({},'',location.pathname + '/fixture-chat');",
          "if (fresh) { window.history.pushState({},'',location.pathname + '/fixture-chat'); document.querySelector('#turns').replaceChildren(); showTurn(prompt, reply); }",
        )
      : html;
    pageBodies.set(tab, body);
    if (!configuredTabs.has(tab)) {
      configuredTabs.add(tab);
      tab.on("Fetch.requestPaused", raw => {
        const { requestId, resourceType } = z.object({ requestId: z.string(), resourceType: z.string() }).parse(raw);
        const currentBody = pageBodies.get(tab) ?? "";
        void tab.send("Fetch.fulfillRequest", { requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
          body: Buffer.from(resourceType === "Document" ? currentBody : "").toString("base64"),
        }).catch(() => {}); // a closed target may cancel the fixture favicon
      });
      tab.on("Runtime.consoleAPICalled", raw => {
        const event = z.object({ args: z.array(z.object({ value: z.unknown().optional() })) }).parse(raw);
        const line = event.args[0]?.value;
        if (typeof line === "string" && line.startsWith("fixture ")) events.push(line);
      });
    }
    await tab.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await tab.send("Runtime.enable");
    if (viewport) await tab.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false });
    await navigate.call(tab, pageScreen === "sorry" ? "https://www.google.com/sorry/index" : pageScreen === "verification" ? "https://accounts.google.com/signin/challenge" : url);
  });
  return {
    events,
    setScreen(next: Screen) { activeScreen = next; },
    [Symbol.dispose]: () => intercept.mockRestore(),
  };
}

// The executable is no browser: had the session launched it, the driver would
// report browser_launch_failed instead.
test("a Chromium session refuses an unclaimed profile when the driver connects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-profile-"));
  const profileDir = join(dir, "profile");
  mkdirSync(profileDir);
  writeFileSync(join(profileDir, "left by another browser"), "");
  const session = new ChromiumSession({ executable: process.execPath, profileDir, headless: true, requireOwned: false }, email);
  try {
    const request = { prompt: "must not send", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") };
    await expect(runDriver(request, AbortSignal.timeout(10_000), session)).rejects.toMatchObject({ message: "browser_profile_refused", exitCode: 78 });
  } finally { await removeMockCliDir(dir); }
});

test("a Chromium session reports Google's refusal that its page program confirmed when a tab then reads a sign-in screen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-precedence-"));
  const blank = { loaderId: "blank", url: "about:blank" };
  const { pipe } = pipeShowing([blank, blank, { loaderId: "committed", url: "https://gemini.google.com/app" }], () => ({ loginRequired: true }));
  const launch = spyOn(CdpPipe, "launch").mockResolvedValue(pipe);
  const session = new ChromiumSession({ executable: process.execPath, profileDir: join(dir, "profile"), headless: true, requireOwned: false }, email);
  const options = { signal: AbortSignal.timeout(10_000), timeout: 10_000 };
  try {
    await session.connect(options);
    // aside-page.js exposes its own confirmation as gemination.googleSorry.
    const program = 'globalThis.gemination = { googleSorry: true }; const tab = await openTab("https://gemini.google.com/app"); await tab.evaluate(() => 1, undefined);';
    await expect(session.repl(program, options)).rejects.toMatchObject({ message: "google_sorry", exitCode: 75 });
  } finally {
    launch.mockRestore();
    await removeMockCliDir(dir);
  }
}, 30_000);

// A cold first start has kept Chrome on CI runners from answering DevTools
// within 15 s. The stand-in starts through /bin/sh. On Windows it would have to
// be a compiled Bun program reading the pipe descriptors it inherits, which is
// untried; the start limit is the same code on every OS.
test.skipIf(process.platform === "win32")("a browser that first answers DevTools after 20 s still starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-slow-"));
  const executable = join(dir, "slow-browser");
  writeFileSync(executable, `#!/bin/sh\nexec ${shellQuote(process.execPath)} run --no-env-file ${shellQuote(join(import.meta.dir, "fixtures/slow-cdp-browser.ts"))} 20000\n`, { mode: 0o700 });
  try {
    const pipe = await CdpPipe.launch({ executable, profileDir: join(dir, "profile"), headless: true }, AbortSignal.timeout(40_000));
    try { expect(await pipe.send("Browser.getVersion")).toEqual({}); }
    finally { await pipe.close(); }
  } finally { await removeMockCliDir(dir); }
}, 45_000);

const required = process.env.GEMINATION_TEST_BROWSERS;
const kinds = required ? required.split(",").map(value => family.parse(value)) : family.options.filter(kind => kind !== "ego-lite" && findChromium({ kind }));
const override = process.env.GEMINATION_TEST_BROWSER_BIN;
if (override && (!required || kinds.length !== 1)) throw new Error("Select exactly one GEMINATION_TEST_BROWSERS product for GEMINATION_TEST_BROWSER_BIN.");
for (const kind of kinds) {
  const executable = findChromium({ kind, override });
  if (!executable) throw new Error(`CI requires an installed ${kind}; not downloading a browser.`);
  const headless = process.env.GEMINATION_TEST_HEADED !== "1";
  // A launch that can be the first of a run gets room for a cold start, which
  // the driver allows 30 s. The follow-up turn starts the same browser and
  // profile again, so its start is warm.
  test(`${kind}: a dedicated profile sends one multiline turn, restores the mode and resumes the verified chat`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-turn-"));
    const launch = fixtureLaunch(executable, dir, headless);
    const request = { prompt: "first line\nnext line", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown"), includeConversation: true, webModel: second };
    using fixture = interceptLocalPages();
    const session = new ChromiumSession(launch, email);
    try {
      const reply = await runDriver(request, AbortSignal.timeout(45_000), session);
      expect(reply).toMatchObject({ text: "Read: first line next line", sends: 1, models: [first, { ...second, thinking: [] }], conversation: { id: "fixture-chat", turns: 1 } });
      expect(fixture.events.splice(0)).toEqual(["fixture mode " + second.id, "fixture send " + second.id, "fixture mode " + first.id]);
      const followup = new ChromiumSession(launch, email);
      const continuation = { id: "fixture-chat", turns: 1, replyHash: createHash("sha256").update(reply.text).digest("hex") };
      let targetCreations = 0;
      const originalSend = CdpPipe.prototype.send;
      const tracker = spyOn(CdpPipe.prototype, "send").mockImplementation(function(this: CdpPipe, method, params, sessionId) {
        if (method === "Target.createTarget") targetCreations++;
        return originalSend.call(this, method, params, sessionId);
      });
      let final;
      try {
        final = await runDriver({ ...request, prompt: "tool result", continuation }, AbortSignal.timeout(20_000), followup);
      } finally {
        tracker.mockRestore();
      }
      expect(final).toMatchObject({ text: "Read: tool result", sends: 1, conversation: { id: "fixture-chat", turns: 2 } });
      expect(targetCreations).toBe(1);
      expect(fixture.events).toEqual(["fixture mode " + second.id, "fixture send " + second.id, "fixture mode " + first.id]);
      fixture.events.splice(0);
      fixture.setScreen("saved-other-account");
      const changedAccount = { id: "fixture-chat", turns: 2, replyHash: createHash("sha256").update(final.text).digest("hex") };
      await expect(runDriver({ ...request, prompt: "must not send", continuation: changedAccount }, AbortSignal.timeout(20_000),
        new ChromiumSession(launch, email))).rejects.toThrow("account_mismatch");
      expect(fixture.events.filter(event => event === "fixture click" || event.startsWith("fixture send "))).toEqual([]);
    } finally { await removeMockCliDir(dir); }
  }, 100_000);
  test.each([
    ["other account", "account_mismatch"], ["sorry", "google_sorry"], ["captcha", "google_sorry"],
    ["verification", "browser_login_required"], ["signed out", "browser_login_required"],
  ] as const)(`${kind}: %s stops the local page without sending or changing its picker`, async (screen, reason) => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-refusal-"));
    using fixture = interceptLocalPages(screen);
    const session = new ChromiumSession(fixtureLaunch(executable, dir, headless), email);
    try {
      await expect(runDriver({ prompt: "must not send", allowResend: true, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") }, AbortSignal.timeout(45_000), session)).rejects.toThrow(reason);
      expect(fixture.events).toEqual([]);
    } finally { await removeMockCliDir(dir); }
  }, 60_000);
  test(`${kind}: a locator waits for one attached element even when it is not displayed`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-locator-"));
    using fixture = interceptLocalPages();
    const pipe = await CdpPipe.launch(fixtureLaunch(executable, dir, headless), AbortSignal.timeout(45_000));
    try {
      const tab = await ChromiumTab.create(pipe, { email, refusal: {} });
      await tab.navigate("https://gemini.google.com/app");
      const mark = tab.locator("model-response .response-footer.complete");
      const addReply = () => tab.evaluate(() => {
        document.body.insertAdjacentHTML("beforeend", '<model-response><div class="response-footer complete"></div></model-response>');
      }, undefined);
      // The waits poll on a timer, and on Windows CI expect(...).rejects never
      // saw such a wait settle. Each outcome is awaited, then compared.
      const outcome = (wait: Promise<void>) => wait.then(() => "passed", (error: Error) => error.message);
      // Nothing matches yet, so the wait must run out rather than pass as hidden.
      expect(await outcome(mark.waitFor({ state: "attached", timeout: 300 }))).toBe("locator timed out");
      await addReply();
      await mark.waitFor({ state: "attached", timeout: 5_000 });
      // The empty footer is in the document but has no size.
      expect(await outcome(mark.waitFor({ state: "visible", timeout: 300 }))).toBe("locator timed out");
      await addReply();
      expect(await outcome(mark.waitFor({ state: "attached", timeout: 5_000 }))).toBe("ambiguous_browser_control");
      expect(fixture.events).toEqual([]);
    } finally {
      await pipe.close();
      await removeMockCliDir(dir);
    }
  }, 60_000);
  test.each([[1280, 700], [1280, 800], [1920, 1080]] as const)(
    `${kind}: a visible footer link with a hidden Google bar sends once at %dx%d`, async (width, height) => {
      const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-footer-"));
      using fixture = interceptLocalPages("plain-account-link", { width, height });
      const session = new ChromiumSession(fixtureLaunch(executable, dir, headless), email);
      try {
        const reply = await runDriver({ prompt: "footer turn", allowResend: false, minSendIntervalMs: 0,
          cooldownPath: join(dir, "cooldown") }, AbortSignal.timeout(15_000), session);
        expect(reply).toMatchObject({ text: "Read: footer turn", sends: 1 });
        expect(fixture.events).toEqual([`fixture viewport ${width}x${height} header 0x0 link 232x37`, "fixture send " + first.id]);
      } finally { await removeMockCliDir(dir); }
    }, 20_000);
  test(`${kind}: resolves Korean aria-labelledby account links and re-rendered tool-less fresh turns`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-ko-"));
    const launch = fixtureLaunch(executable, dir, headless);
    const request = { prompt: "korean plain prompt", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown"), includeConversation: true };
    using fixture = interceptLocalPages("korean-labelledby-rerender");
    try {
      const reply = await runDriver(request, AbortSignal.timeout(45_000), new ChromiumSession(launch, email));
      expect(reply).toMatchObject({ text: "Read: korean plain prompt", sends: 1 });
    } finally { await removeMockCliDir(dir); }
  }, 60_000);
  test(`${kind}: a form backed by textContent sends a 288-line tool prompt intact and resumes with CRLF`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-form-text-"));
    const launch = fixtureLaunch(executable, dir, headless);
    const lines = Array.from({ length: 288 }, (_, i) => i === 0 ? "x".repeat(222) : i % 12 === 0 ? ""
      : i % 7 === 0 ? '  \t한글 😀 <b>plain</b> &amp;  ' : '    {"tool":"lookup","index":' + i + '}');
    const prompt = lines.join("\n").padEnd(15_421, "z");
    const request = { prompt, allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown"), includeConversation: true };
    using fixture = interceptLocalPages("native-text");
    try {
      const reply = await runDriver(request, AbortSignal.timeout(20_000), new ChromiumSession(launch, email));
      expect(reply).toMatchObject({ text: "Read: " + prompt.replace(/\s+/g, " "), sends: 1 });
      const continuation = { id: "fixture-chat", turns: 1, replyHash: createHash("sha256").update(reply.text).digest("hex") };
      const follow = await runDriver({ ...request, prompt: "one\r\n\r\n  two\r\n", continuation },
        AbortSignal.timeout(20_000), new ChromiumSession(launch, email));
      expect(follow).toMatchObject({ text: "Read: one two", sends: 1, conversation: { turns: 2 } });
      expect(fixture.events.filter(e => e.startsWith("fixture model "))).toEqual([
        "fixture model " + JSON.stringify(prompt), 'fixture model "one\\n\\n  two\\n"',
      ]);
      expect(fixture.events.filter(e => e === "fixture click")).toHaveLength(2);
    } finally { await removeMockCliDir(dir); }
  }, 45_000);
  test(`${kind}: a settled section waits for its visible body and skips the toolbar inside its layout wrapper`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-hydrate-"));
    using fixture = interceptLocalPages("native-hydrate");
    try {
      const reply = await runDriver({ prompt: "late content", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") },
        AbortSignal.timeout(15_000), new ChromiumSession(fixtureLaunch(executable, dir, headless), email));
      expect(reply).toMatchObject({ text: "Read: late content", sends: 1 });
      expect(fixture.events.filter(event => event === "fixture click")).toHaveLength(1);
    } finally { await removeMockCliDir(dir); }
  }, 25_000);
  test.each([["native-prevent"], ["native-replace"]] as const)(
    `${kind}: %s aborts a cancelled or superseded edit without overwriting or sending`, async screen => {
      const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-guard-"));
      using fixture = interceptLocalPages(screen);
      try {
        await expect(runDriver({ prompt: "first\nsecond", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") },
          AbortSignal.timeout(15_000), new ChromiumSession(fixtureLaunch(executable, dir, headless), email))).rejects.toThrow("conversation_mismatch");
        expect(fixture.events).toContain("fixture beforeinput");
        expect(fixture.events).not.toContain("fixture filled");
        expect(fixture.events).not.toContain("fixture click");
      } finally { await removeMockCliDir(dir); }
    }, 25_000);
  test(`${kind}: losing line breaks after input stops a form before the click`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-flatten-"));
    using fixture = interceptLocalPages("native-flatten");
    try {
      await expect(runDriver({ prompt: "one\n\ntwo", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") },
        AbortSignal.timeout(15_000), new ChromiumSession(fixtureLaunch(executable, dir, headless), email))).rejects.toThrow("conversation_mismatch");
      expect(fixture.events).toContain("fixture filled");
      expect(fixture.events).not.toContain("fixture click");
    } finally { await removeMockCliDir(dir); }
  }, 25_000);
  test(`${kind}: native form and sibling sections send once, exclude the toolbar and resume the saved body`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-native-"));
    const launch = fixtureLaunch(executable, dir, headless);
    const request = { prompt: "native prompt", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown"), includeConversation: true };
    using fixture = interceptLocalPages("native");
    try {
      const reply = await runDriver(request, AbortSignal.timeout(30_000), new ChromiumSession(launch, email));
      expect(reply).toMatchObject({ text: "Read: native prompt", sends: 1, conversation: { id: "fixture-chat", turns: 1 } });
      expect(reply.text).not.toMatch(/Copy|Share|More/);
      const firstEvents = fixture.events.splice(0);
      expect(firstEvents).toContain("fixture filled");
      expect(firstEvents.filter(event => event === "fixture click")).toHaveLength(1);
      expect(firstEvents.filter(event => event.startsWith("fixture send "))).toEqual(["fixture send " + first.id]);
      expect(firstEvents).toContain("fixture settle 1");
      const followup = new ChromiumSession(launch, email);
      const continuation = { id: "fixture-chat", turns: 1, replyHash: createHash("sha256").update(reply.text).digest("hex") };
      const final = await runDriver({ ...request, prompt: "native follow-up", continuation }, AbortSignal.timeout(20_000), followup);
      expect(final).toMatchObject({ text: "Read: native follow-up", sends: 1, conversation: { id: "fixture-chat", turns: 2 } });
      expect(fixture.events).toContain("fixture restore 1");
      expect(fixture.events.filter(event => event === "fixture filled")).toHaveLength(1);
      expect(fixture.events.filter(event => event === "fixture click")).toHaveLength(1);
      expect(fixture.events.filter(event => event.startsWith("fixture send "))).toEqual(["fixture send " + first.id]);
      expect(fixture.events).toContain("fixture settle 2");
    } finally { await removeMockCliDir(dir); }
  }, 60_000);
  test(`${kind}: native reply waits through a late settle and excludes the action toolbar`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-native-late-"));
    using fixture = interceptLocalPages("native-late");
    try {
      const reply = await runDriver({ prompt: "late native", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") },
        AbortSignal.timeout(20_000), new ChromiumSession(fixtureLaunch(executable, dir, headless), email));
      expect(reply).toMatchObject({ text: "Read: late native", sends: 1 });
      expect(reply.text).not.toMatch(/Copy|Share|More|Still writing/);
      const events = fixture.events;
      expect(events.filter(event => event === "fixture click")).toHaveLength(1);
      expect(events.filter(event => event.startsWith("fixture send "))).toEqual(["fixture send " + first.id]);
      expect(events).toContain("fixture stop hidden");
      expect(events).toContain("fixture settle 1");
      expect(events.indexOf("fixture stop hidden")).toBeLessThan(events.indexOf("fixture settle 1"));
    } finally { await removeMockCliDir(dir); }
  }, 30_000);
  test(`${kind}: a button matching both send selectors is one element and sends once`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-native-overlap-"));
    using fixture = interceptLocalPages("native-overlap");
    try {
      const reply = await runDriver({ prompt: "overlap native", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") },
        AbortSignal.timeout(20_000), new ChromiumSession(fixtureLaunch(executable, dir, headless), email));
      expect(reply).toMatchObject({ text: "Read: overlap native", sends: 1 });
      expect(fixture.events.filter(event => event === "fixture click")).toHaveLength(1);
      expect(fixture.events.filter(event => event.startsWith("fixture send "))).toEqual(["fixture send " + first.id]);
      expect(fixture.events).toContain("fixture settle 1");
    } finally { await removeMockCliDir(dir); }
  }, 30_000);
  test(`${kind}: mismatched, ambiguous or disabled native Send controls are not clicked`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-native-control-"));
    const launch = fixtureLaunch(executable, dir, headless);
    try {
      for (const screen of ["native-mismatch", "native-ambiguous", "native-disabled", "native-aria-disabled", "native-stale"] as const) {
        await expectUnsentControl(launch, dir, screen);
      }
    } finally { await removeMockCliDir(dir); }
  }, 60_000);
  test.each([["native-wrong-question"], ["native-foreign-response"]] as const)(
    `${kind}: %s rejects the reply as conversation_mismatch`, async screen => {
      const dir = mkdtempSync(join(tmpdir(), "gemination-cdp-native-reply-"));
      using fixture = interceptLocalPages(screen);
      const session = new ChromiumSession(fixtureLaunch(executable, dir, headless), email);
      try {
        await expect(runDriver({ prompt: "mismatch reply", allowResend: false, minSendIntervalMs: 0, cooldownPath: join(dir, "cooldown") },
          AbortSignal.timeout(20_000), session)).rejects.toThrow("conversation_mismatch");
        expect(fixture.events).toContain("fixture filled");
        expect(fixture.events.filter(event => event === "fixture click")).toHaveLength(1);
        expect(fixture.events.filter(event => event.startsWith("fixture send "))).toEqual(["fixture send " + first.id]);
      } finally { await removeMockCliDir(dir); }
    }, 30_000);
}
