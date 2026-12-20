import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChromiumBatch } from "../src/chromium-driver.ts";
import { ChromiumTab } from "../src/cdp-tab.ts";
import { CdpPipe } from "../src/cdp-pipe.ts";
import { family, findChromium } from "../src/chromium-settings.ts";
import { runDriver } from "../src/page-driver.ts";
import { removeMockCliDir } from "./helpers/mock-cli.ts";

const first = { id: "1111111111111111", label: "First" };
const second = { id: "2222222222222222", label: "Second" };
const email = "fixture@example.test";
const fixture = await Bun.file(join(import.meta.dir, "fixtures/chromium-chat.html")).text();
// Hold the first reply until the test observes a second reply or cancellation.
// Give each chat its own saved transcript, like distinct chat URLs in Gemini.
const html = fixture
  .replaceAll("location.pathname.endsWith('/fixture-chat')", "location.pathname.includes('/fixture-')")
  .replace("if (fresh) window.history.pushState({},'',location.pathname + '/fixture-chat');", "")
  .replace("history.push([prompt,reply]);", `
    if (prompt.startsWith('slow')) document.querySelector('model-response:last-child .complete').classList.remove('complete');
    if (fresh) window.history.pushState({},'',location.pathname + '/fixture-' + prompt);
    history.push([prompt,reply]);`)
  .replaceAll("'fixture-history'", "'fixture-history' + location.pathname");

const binary = process.env.GEMINATION_TEST_BROWSER_BIN;
const product = process.env.GEMINATION_TEST_BROWSERS?.split(",")[0];
const browser = findChromium({ kind: product ? family.parse(product) : undefined, override: binary });
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

test.skipIf(!browser)("one dedicated browser isolates outstanding replies, saved chats, picker changes and cancellation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-parallel-tabs-"));
  let executable = browser!;
  if (process.platform === "darwin") {
    executable = join(dir, "fixture-browser");
    writeFileSync(executable, "#!/bin/sh\nexec " + quote(browser!) + " --use-mock-keychain '--host-resolver-rules=MAP * ~NOTFOUND' \"$@\"\n", { mode: 0o700 });
  }
  const batch = new ChromiumBatch({ executable, profileDir: join(dir, "profile"), headless: process.env.GEMINATION_TEST_HEADED !== "1", requireOwned: false }, email, undefined, true);
  const launches = spyOn(CdpPipe, "launch");
  const tabs: ChromiumTab[] = [];
  const events: string[] = [];
  let wrongSavedAccount = false;
  const wrongAccountHtml = html.replace(email, "wrong@example.test");
  let targetCreations = 0;
  const originalSend = CdpPipe.prototype.send;
  const targetTracker = spyOn(CdpPipe.prototype, "send").mockImplementation(function(this: CdpPipe, method, params, sessionId) {
    if (method === "Target.createTarget") targetCreations++;
    return originalSend.call(this, method, params, sessionId);
  });
  const configuredTabs = new WeakSet<ChromiumTab>();
  const navigate = ChromiumTab.prototype.navigate;
  // Every navigation and subresource is fulfilled locally before DNS/TLS.
  const intercept = spyOn(ChromiumTab.prototype, "navigate").mockImplementation(async function(this: ChromiumTab, url) {
    tabs.push(this);
    if (!configuredTabs.has(this)) {
      configuredTabs.add(this);
      this.on("Fetch.requestPaused", raw => {
        const { requestId, resourceType, request } = raw as { requestId: string; resourceType: string; request: { url: string } };
        const body = resourceType === "Document" && wrongSavedAccount && request.url.includes("/fixture-slow") ? wrongAccountHtml : html;
        void this.send("Fetch.fulfillRequest", { requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
          body: Buffer.from(resourceType === "Document" ? body : "").toString("base64"),
        }).catch(() => {});
      });
      this.on("Runtime.consoleAPICalled", raw => {
        const line = (raw as { args: { value?: string }[] }).args[0]?.value;
        if (typeof line === "string" && line.startsWith("fixture ")) events.push(line);
      });
    }
    await this.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await this.send("Runtime.enable");
    await navigate.call(this, url);
  });
  const request = { minSendIntervalMs: 0, allowResend: true, cooldownPath: join(dir, "cooldown"), includeConversation: true, listModels: true, browserTimeoutMs: 50_000 };
  const history = (id: string) => ({ id: "fixture-" + id, turns: 1, replyHash: createHash("sha256").update("Read: " + id).digest("hex") });
  const abort = new AbortController();
  const sent = Promise.withResolvers<void>();
  const slow = runDriver({ ...request, prompt: "slow", webModel: second }, abort.signal, batch.session(), sent.resolve);
  try {
    await Promise.race([sent.promise, slow.then(() => { throw new Error("first reply was not held"); })]);
    expect(events).toEqual(["fixture mode " + second.id, "fixture send " + second.id, "fixture mode " + first.id]);
    const fast = await runDriver({ ...request, prompt: "fast", webModel: first }, abort.signal, batch.session(), () => {});
    expect(fast).toMatchObject({ text: "Read: fast", sends: 1, conversation: { id: "fixture-fast", turns: 1 } });
    const release = () => tabs.find(tab => tab.url().endsWith("/fixture-slow"))!.send("Runtime.evaluate", {
      expression: "document.querySelector('model-response:last-child .response-footer').classList.add('complete')",
    });
    await release();
    expect(await slow).toMatchObject({ text: "Read: slow", sends: 1, conversation: { id: "fixture-slow", turns: 1 } });

    expect(targetCreations).toBe(2);
    expect(new Set(tabs).size).toBe(2);
    tabs.length = 0;
    const followupSent = Promise.withResolvers<void>();
    const followup = runDriver({ ...request, prompt: "slow-next", webModel: second, continuation: history("slow") }, abort.signal, batch.session(), followupSent.resolve);
    await Promise.race([followupSent.promise, followup.then(() => { throw new Error("follow-up was not held"); })]);
    const sibling = new AbortController();
    const siblingSent = Promise.withResolvers<void>();
    const cancelled = runDriver({ ...request, prompt: "slow-cancel", webModel: second, continuation: history("fast") }, sibling.signal, batch.session(), siblingSent.resolve);
    await Promise.race([siblingSent.promise, cancelled.then(() => { throw new Error("sibling was not held"); })]);
    sibling.abort();
    await expect(cancelled).rejects.toThrow();
    await release();
    const final = await followup;
    expect(final).toMatchObject({ text: "Read: slow-next", sends: 1, conversation: { id: "fixture-slow", turns: 2 } });
    expect(events.filter(event => event.startsWith("fixture send"))).toHaveLength(4);
    expect(events.at(-1)).toBe("fixture mode " + first.id);
    expect(launches).toHaveBeenCalledTimes(1);
    // Both follow-ups reused their retained Chromium targets.
    expect(targetCreations).toBe(2);
    expect(new Set(tabs).size).toBe(2);
    // A different account on the retained saved chat stops before Send.
    wrongSavedAccount = true;
    const mismatchedContinuation = {
      id: "fixture-slow", turns: 2, replyHash: createHash("sha256").update(final.text).digest("hex"),
    };
    const beforeMismatch = events.length;
    await expect(runDriver({ ...request, prompt: "must-not-send", webModel: second, continuation: mismatchedContinuation },
      AbortSignal.timeout(20_000), batch.session(mismatchedContinuation))).rejects.toThrow("account_mismatch");
    expect(targetCreations).toBe(2);
    expect(events.slice(beforeMismatch).filter(event => event === "fixture click" || event.startsWith("fixture send"))).toEqual([]);
  } finally {
    abort.abort();
    await slow.catch(() => {});
    await batch.close();
    targetTracker.mockRestore();
    intercept.mockRestore();
    launches.mockRestore();
    await removeMockCliDir(dir);
  }
}, 90_000);
