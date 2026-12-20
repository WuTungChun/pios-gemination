import { AsyncLocalStorage } from "node:async_hooks";
import { createContext, Script } from "node:vm";
import { z } from "zod";
import type { Refusal } from "./cdp-tab.ts";
import { BrowserDriverError, failureFrom, pageFailure, type BrowserSession, type ReplOptions } from "./page-driver.ts";
import { ProviderError } from "./provider-release.ts";

// Exit status for a refused profile; the gateway answers 503 browser_profile_refused.
const profileRefusedExit = 78;
// The page program's own confirmation of Google's refusal, such as a
// challenge in the document that no tab address shows.
const programSorry = z.object({ googleSorry: z.literal(true) });

// Each refusal names its remedy when the gateway starts. A request reports one
// code, and no browser starts.
export function checkedProfile(claim: () => string): string {
  try {
    return claim();
  } catch (error) {
    if (error instanceof ProviderError) throw new BrowserDriverError("browser_profile_refused", profileRefusedExit);
    throw error;
  }
}

export interface PageTab {
  navigate(url: string): Promise<void>;
  snapshot(): Promise<unknown>;
  close(): Promise<void>;
}

export type ContinuationTabIdentity = { readonly id: string; readonly turns: number; readonly replyHash: string };

function continuationTabKey(value: ContinuationTabIdentity) {
  return JSON.stringify([value.id, value.turns, value.replyHash]);
}

// A small in-process cache of tabs whose continuation receipt was just
// verified. Keys include the complete receipt, so a stale turn or edited
// reply cannot borrow the tab. The owning browser batch bounds its lifetime.
export class ContinuationTabPool<Tab extends PageTab> {
  private readonly tabs = new Map<string, Tab>();
  private gate: Promise<void> = Promise.resolve();
  constructor(private readonly limit = 4) {}

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.gate.then(work, work);
    this.gate = result.then(() => {}, () => {});
    return result;
  }

  take(identity: ContinuationTabIdentity): Promise<Tab | undefined> {
    return this.exclusive(async () => {
      const key = continuationTabKey(identity);
      const tab = this.tabs.get(key);
      if (tab) this.tabs.delete(key);
      return tab;
    });
  }

  put(identity: ContinuationTabIdentity, tab: Tab): Promise<void> {
    return this.exclusive(async () => {
      const key = continuationTabKey(identity);
      const previous = this.tabs.get(key);
      this.tabs.delete(key);
      if (previous && previous !== tab) await previous.close();
      this.tabs.set(key, tab);
      while (this.tabs.size > this.limit) {
        const oldest = this.tabs.entries().next().value as [string, Tab] | undefined;
        if (!oldest) break;
        this.tabs.delete(oldest[0]);
        try {
          await oldest[1].close();
        } catch (error) {
          this.tabs.delete(key);
          await tab.close().catch(() => {});
          throw error;
        }
      }
    });
  }

  close(): Promise<void> {
    return this.exclusive(async () => {
      const tabs = [...this.tabs.values()];
      this.tabs.clear();
      const results = await Promise.allSettled(tabs.map(tab => tab.close()));
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
  }
}

interface BrowserHost { close(): Promise<void> }
type Launch<Host> = (signal: AbortSignal) => Promise<Host>;

// All turns under one account lease borrow the same browser. Canceling a
// turn only stops its wait for launch. The gateway owns the batch lifetime.
export class HostedBrowserBatch<Host extends BrowserHost> {
  private host?: Promise<Host>;
  private readonly lifetime = new AbortController();
  constructor(private readonly launch: Launch<Host>) {}
  protected readonly borrow = () => this.host ??= this.launch(this.lifetime.signal);
  async close() {
    this.lifetime.abort();
    const host = await this.host?.catch(() => undefined); // Failed launches clean up their own process.
    await host?.close();
  }
}

// Each turn owns its VM, tabs and output buffers. Only shipped document
// functions run in a tab. A sibling awaiting its reply keeps the host alive.
export abstract class HostedPageSession<Host extends BrowserHost, Tab extends PageTab> implements BrowserSession {
  readonly dedicatedProfile = true;
  private host?: Host;
  private readonly tabs = new Set<Tab>();
  private readonly closing = new Map<Tab, Promise<void>>();
  private closed = false;
  protected readonly refusal: Refusal;
  private readonly output = new AsyncLocalStorage<string[]>();
  private readonly realm: ReturnType<typeof createContext>;
  private resumeContinuation?: ContinuationTabIdentity;
  private offeredContinuationTab?: Tab;
  private retainedContinuation?: ContinuationTabIdentity;
  constructor(readonly email: string, readonly modeId: string | undefined,
    private readonly launch: Launch<Host>, private readonly borrow?: () => Promise<Host>,
    refusal: Refusal = {}, private readonly retainedTabs?: ContinuationTabPool<Tab>,
    resumeContinuation?: ContinuationTabIdentity) {
    this.refusal = refusal;
    this.resumeContinuation = resumeContinuation;
    this.realm = createContext({ URL, setTimeout, clearTimeout, Error,
      console: { log: (line: string) => this.output.getStore()?.push(line) },
      openTab: async (url: string) => {
        if (!this.host || this.closed || this.refusal.reason) throw pageFailure(this.refusal.reason);
        const resume = this.resumeContinuation;
        this.resumeContinuation = undefined;
        const retained = resume && this.retainedTabs ? await this.retainedTabs.take(resume) : undefined;
        const tab = retained ?? await this.createTab(this.host);
        if (this.closed) {
          await tab.close();
          throw pageFailure();
        }
        this.tabs.add(tab);
        await this.onTabOpen(tab);
        await tab.navigate(url);
        return tab;
      },
      closeTab: (tab: Tab) => this.closeTab(tab), snapshot: (tab: Tab) => tab.snapshot(),
      retainTab: (tab: Tab) => this.offerContinuationTab(tab),
    });
  }
  protected abstract createTab(host: Host): Promise<Tab>;
  protected async onTabOpen(_tab: Tab) {}
  private offerContinuationTab(tab: Tab) {
    if (!this.closed && this.tabs.has(tab)) this.offeredContinuationTab = tab;
  }
  retainContinuationTab(identity: ContinuationTabIdentity) {
    if (!this.retainedTabs || !this.offeredContinuationTab || this.closed) return false;
    this.retainedContinuation = identity;
    return true;
  }
  async connect({ signal }: ReplOptions) {
    signal.throwIfAborted();
    if (!this.borrow) {
      this.host = await this.launch(signal);
      return;
    }
    const stop = Promise.withResolvers<never>();
    const abort = () => stop.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try { this.host = await Promise.race([this.borrow(), stop.promise]); }
    finally { signal.removeEventListener("abort", abort); }
  }
  // A refusal that a tab latched ends the session. Google's refusal outranks a
  // sign-in screen, as in the tabs: only google_sorry starts the shared
  // network cooldown.
  private throwIfRefused() {
    const { reason } = this.refusal;
    if (reason) throw pageFailure(programSorry.safeParse(this.realm.gemination).success ? "google_sorry" : reason);
  }
  async repl(code: string, { signal }: ReplOptions): Promise<string[]> {
    signal.throwIfAborted();
    const stop = Promise.withResolvers<never>();
    const abort = () => stop.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const lines: string[] = [];
    try {
      const script = new Script(`(async () => {\n${code}\n})()`, { filename: "gemination-page-session" });
      await Promise.race([this.output.run(lines, () => script.runInContext(this.realm)), stop.promise]);
      this.throwIfRefused();
      return lines;
    } catch (error) {
      this.throwIfRefused();
      signal.throwIfAborted();
      if (error instanceof BrowserDriverError) throw error;
      throw pageFailure(error instanceof Error ? error.message : undefined, failureFrom("repl", error));
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  private closeTab(tab: Tab): Promise<void> {
    let closing = this.closing.get(tab);
    if (!closing) {
      closing = Promise.resolve().then(() => tab.close());
      this.closing.set(tab, closing);
    }
    return closing;
  }
  async close() {
    this.closed = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (!this.borrow) return await this.host?.close();
      const keep = this.retainedContinuation && this.offeredContinuationTab ? this.offeredContinuationTab : undefined;
      const toClose = [...this.tabs].filter(tab => tab !== keep);
      // A successful borrowed turn must prove every owned tab was closed.
      await Promise.race([
        Promise.all(toClose.map(tab => this.closeTab(tab))),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(pageFailure()), 1_000); }),
      ]);
      this.throwIfRefused();
      if (keep && this.retainedContinuation && this.retainedTabs) {
        try {
          await this.retainedTabs.put(this.retainedContinuation, keep);
          this.tabs.delete(keep);
          return;
        } catch (error) {
          await this.closeTab(keep).catch(() => {});
          throw error;
        }
      }
      await Promise.all([...(keep ? [this.closeTab(keep)] : [])]);
    } finally {
      clearTimeout(timer);
      this.throwIfRefused();
    }
  }
}
