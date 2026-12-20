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
  protected readonly refusal: Refusal = {};
  private readonly output = new AsyncLocalStorage<string[]>();
  private readonly realm = createContext({ URL, setTimeout, clearTimeout, Error,
    console: { log: (line: string) => this.output.getStore()?.push(line) },
    openTab: async (url: string) => {
      if (!this.host || this.closed || this.refusal.reason) throw pageFailure(this.refusal.reason);
      const tab = await this.createTab(this.host);
      if (this.closed) {
        await tab.close();
        throw pageFailure();
      }
      this.tabs.add(tab);
      await tab.navigate(url);
      return tab;
    },
    closeTab: (tab: Tab) => this.closeTab(tab), snapshot: (tab: Tab) => tab.snapshot(),
  });
  constructor(readonly email: string, readonly modeId: string | undefined,
    private readonly launch: Launch<Host>, private readonly borrow?: () => Promise<Host>) {}
  protected abstract createTab(host: Host): Promise<Tab>;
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
      // A successful borrowed turn must prove every owned tab was closed.
      // Do not silently reuse a host after an uncertain or failed cleanup.
      // Keep the original close promise so an idempotent second close cannot
      // mask a failed first close.
      await Promise.race([
        Promise.all([...this.tabs].map(tab => this.closeTab(tab))),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(pageFailure()), 1_000); }),
      ]);
    } finally {
      clearTimeout(timer);
      this.throwIfRefused();
    }
  }
}
