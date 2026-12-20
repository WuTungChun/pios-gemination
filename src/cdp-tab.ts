import { z } from "zod";
import { CdpPipe } from "./cdp-pipe.ts";
import { PageLocator } from "./cdp-locator.ts";
import { BrowserDriverError, type BrowserTelemetry } from "./page-driver.ts";

const frame = z.object({ id: z.string(), parentId: z.string().optional(), loaderId: z.string().optional(), url: z.string(), urlFragment: z.string().optional() });
const objectId = z.object({ objectId: z.string() });
const evaluation = z.object({ result: z.object({ value: z.unknown() }), exceptionDetails: z.unknown().optional() });
const accessibilityNodes = z.object({ nodes: z.array(z.object({ ignored: z.boolean(), name: z.object({ value: z.string() }).optional(), backendDOMNodeId: z.number().optional() })) });
export type Role = { readonly role: string; readonly name: RegExp };
// A signed-out Gemini landing page need not redirect to accounts.google.com.
// Never click the sign-in control or attempt to answer a verification prompt.
export function needsLogin() {
  const visible = (node: Element) => !node.closest('[inert], [aria-hidden="true"]') && getComputedStyle(node).visibility === "visible" && [...node.getClientRects()].some(r => r.width > 0 && r.height > 0);
  if ([...document.querySelectorAll('iframe[src^="https://accounts.google.com/"][src*="challenge"]')].some(visible)) return true;
  return !document.querySelector('a.mavatar-footer-left[aria-label][href^="https://accounts.google.com/"], a.mavatar-footer-left[aria-labelledby][href^="https://accounts.google.com/"]') &&
    [...document.querySelectorAll('a[href^="https://accounts.google.com/ServiceLogin"], a[href^="https://accounts.google.com/v3/signin/"]')].some(visible);
}
// Terminal across all owned tabs, including while another tab is cleaning up.
export type Refusal = { reason?: "google_sorry" | "browser_login_required" };
export type BrowserAccount = { readonly email: string; readonly refusal: Refusal };

// An address a tab shows latches Google's unusual-traffic page or its sign-in.
export function observeRefusal(account: BrowserAccount, href: string) {
  const url = URL.parse(href);
  if (!url) return;
  if (/^(?:www\.)?google\.[a-z.]+$/.test(url.hostname) && url.pathname.startsWith("/sorry")) account.refusal.reason = "google_sorry";
  else if (url.hostname === "accounts.google.com") account.refusal.reason ??= "browser_login_required";
}

export function throwOnRefusal({ refusal: { reason } }: BrowserAccount) {
  if (reason) throw new BrowserDriverError(reason, reason === "google_sorry" ? 75 : 77);
}

// What the page wrapper answers: another origin, a sign-in screen, or the value.
const pageAnswer = z.object({
  value: z.unknown().optional(), loginRequired: z.literal(true).optional(), mismatch: z.literal(true).optional(),
  ambiguous: z.literal(true).optional(),
});
// A sign-in screen latches its refusal, then the tab's own check reports it.
export function pageValue(answer: unknown, account: BrowserAccount, available: () => void): unknown {
  const read = pageAnswer.parse(answer);
  if (read.mismatch) throw new BrowserDriverError("account_mismatch");
  if (read.ambiguous) throw new BrowserDriverError("ambiguous_browser_control");
  if (read.loginRequired) {
    account.refusal.reason ??= "browser_login_required";
    available();
  }
  return read.value;
}

export class ChromiumTab {
  private address = "about:blank";
  private frameId = "";
  private loaderId = "";
  private context?: Promise<number>;
  private listeners: (() => void)[] = [];
  private telemetry?: BrowserTelemetry;
  private networkEnabled = false;
  private closed = false;
  private constructor(private readonly pipe: CdpPipe, private readonly id: string, private readonly session: string, readonly account: BrowserAccount) {}
  static async create(pipe: CdpPipe, account: BrowserAccount, telemetry?: BrowserTelemetry): Promise<ChromiumTab> {
    const { targetId } = z.object({ targetId: z.string() }).parse(await pipe.send("Target.createTarget", { url: "about:blank" }));
    const { sessionId } = z.object({ sessionId: z.string() }).parse(await pipe.send("Target.attachToTarget", { targetId, flatten: true }));
    const tab = new ChromiumTab(pipe, targetId, sessionId, account);
    tab.listeners.push(tab.on("Page.frameNavigated", data => {
      const { frame: current } = z.object({ frame }).parse(data);
      if (!current.parentId) tab.syncFrame(current);
    }), tab.on("Page.navigatedWithinDocument", data => {
      const { frameId, url } = z.object({ frameId: z.string(), url: z.string() }).parse(data);
      if (frameId === tab.frameId) tab.observe(url);
    }));
    await tab.send("Page.enable");
    tab.syncFrame(await tab.mainFrame());
    if (telemetry) await tab.setTelemetry(telemetry);
    return tab;
  }
  async setTelemetry(telemetry?: BrowserTelemetry) {
    this.telemetry = telemetry;
    if (!telemetry) return;
    if (this.networkEnabled) {
      telemetry.observedTabs++;
      return;
    }
    {
      // Passive accounting only. Never record URLs, request IDs, bodies,
      // headers or cookies, or intercept/block/alter a network request.
      const removeRequest = this.on("Network.requestWillBeSent", data => {
        const parsed = z.object({ request: z.object({ url: z.string() }) }).safeParse(data);
        if (parsed.success && /^https?:\/\//i.test(parsed.data.request.url) && this.telemetry) this.telemetry.httpRequests++;
      });
      const removeBytes = this.on("Network.loadingFinished", data => {
        const parsed = z.object({ encodedDataLength: z.number().nonnegative() }).safeParse(data);
        if (parsed.success && this.telemetry) this.telemetry.encodedBytes += Math.floor(parsed.data.encodedDataLength);
      });
      try {
        await this.send("Network.enable");
        this.networkEnabled = true;
        telemetry.observedTabs++;
        this.listeners.push(removeRequest, removeBytes);
      } catch {
        removeRequest();
        removeBytes();
      }
    }
  }
  private syncFrame(current: { readonly id: string; readonly loaderId?: string; readonly url: string; readonly urlFragment?: string }) {
    if (current.id !== this.frameId || (current.loaderId && current.loaderId !== this.loaderId)) {
      this.frameId = current.id;
      if (current.loaderId) this.loaderId = current.loaderId;
      this.context = undefined;
    }
    this.observe(current.url + (current.urlFragment ?? ""));
  }
  // The main frame, with the loader of the document it has committed.
  private async mainFrame() {
    return z.object({ frameTree: z.object({ frame: frame.extend({ loaderId: z.string() }) }) }).parse(await this.send("Page.getFrameTree")).frameTree.frame;
  }
  private observe(href: string) {
    this.address = href;
    observeRefusal(this.account, href);
  }
  private available() {
    if (this.closed) throw new BrowserDriverError("browser_session_failed");
    throwOnRefusal(this.account);
  }
  send(method: string, params: object = {}) { return this.pipe.send(method, params, this.session); }
  on(method: string, listener: (params: unknown) => void) { return this.pipe.on(this.session, method, listener); }
  url() { return this.address; }
  locator(css: string) { return new PageLocator(this, [css]); }
  getByRole(role: string, options: { readonly name: RegExp }) { return new PageLocator(this, [], { role, name: options.name }); }
  async navigate(url: string) {
    this.available();
    const before = (await this.mainFrame()).loaderId;
    const { loaderId, errorText } = z.object({ loaderId: z.string().optional(), errorText: z.string().optional() }).parse(await this.send("Page.navigate", { url }));
    if (errorText) throw new BrowserDriverError("browser_session_failed");
    // Page.navigate answers once the response arrives, before the new document
    // commits. Read the main frame until it shows another document (a
    // same-document navigation has no new loader), so the address reported and
    // every later call belong to the committed document. Report that address,
    // never the requested URL (which could hide a redirect).
    let current = await this.mainFrame();
    while (loaderId && current.loaderId === before) {
      await Bun.sleep(25);
      current = await this.mainFrame();
    }
    this.syncFrame(current);
    this.available();
  }
  async snapshot() {
    this.available();
    return this.send("Accessibility.getFullAXTree", { depth: 2 });
  }
  evaluate<A, R>(fn: (arg: A) => R, arg: A) { return this.call(fn.toString(), arg); }
  async call(source: string, arg: unknown, role?: Role): Promise<unknown> {
    this.available();
    const contextId = await (this.context ??= this.send("Page.createIsolatedWorld", { frameId: this.frameId, worldName: "Gemination" }).then(data =>
      z.object({ executionContextId: z.number() }).parse(data).executionContextId));
    let element: string | undefined;
    try {
      if (role) {
        const { root } = z.object({ root: z.object({ nodeId: z.number() }) }).parse(await this.send("DOM.getDocument", { depth: 0 }));
        const { nodes } = accessibilityNodes.parse(await this.send("Accessibility.queryAXTree", { nodeId: root.nodeId, role: role.role }));
        const matches = nodes.filter(node => !node.ignored && node.name && role.name.test(node.name.value));
        if (matches.length > 1) throw new BrowserDriverError("ambiguous_browser_control");
        if (matches.length) {
          const result = await this.send("DOM.resolveNode", { backendNodeId: matches[0].backendDOMNodeId, executionContextId: contextId });
          element = z.object({ object: objectId }).parse(result).object.objectId;
        }
      }
      this.available();
      const result = evaluation.parse(await this.send("Runtime.callFunctionOn", {
        executionContextId: contextId, functionDeclaration: `async function(arg, node) {
          if (location.origin !== "https://gemini.google.com") return { mismatch: true };
          if ((${needsLogin})()) return { loginRequired: true };
          return { value: await (${source})(arg, node) };
        }`,
        arguments: [{ value: arg }, element ? { objectId: element } : { value: null }], awaitPromise: true, returnByValue: true, userGesture: true,
      }));
      if (result.exceptionDetails) throw new BrowserDriverError("browser_session_failed");
      return pageValue(result.result.value, this.account, () => this.available());
    } finally {
      if (element && !this.closed) await this.send("Runtime.releaseObject", { objectId: element });
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const remove of this.listeners) remove();
    const result = z.object({ success: z.boolean() }).parse(await this.pipe.send("Target.closeTarget", { targetId: this.id }));
    if (!result.success) throw new BrowserDriverError("browser_session_failed");
  }
}
