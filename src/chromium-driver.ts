import { CdpPipe, type ChromiumLaunch } from "./cdp-pipe.ts";
import { ChromiumTab } from "./cdp-tab.ts";
import { chromiumBinding, dedicatedDirectory } from "./chromium-settings.ts";
import { driverMain, type BrowserTelemetry, type DriverContinuation } from "./page-driver.ts";
import { checkedProfile, ContinuationTabPool, HostedBrowserBatch, HostedPageSession, type ContinuationTabIdentity } from "./page-session.ts";
import { browserProxyFromEnv } from "./browser-proxy.ts";
import type { Refusal } from "./cdp-tab.ts";

// ego lite opens only a profile that 'provider login' prepared.
export type ChromiumProfile = ChromiumLaunch & { readonly requireOwned: boolean };

function launchChromium(profile: ChromiumProfile, signal: AbortSignal) {
  const { profileDir, executable, requireOwned } = profile;
  const directory = checkedProfile(() => dedicatedDirectory(profileDir, executable, { requireOwned }));
  return CdpPipe.launch({ ...profile, profileDir: directory }, signal);
}

export class ChromiumBatch extends HostedBrowserBatch<CdpPipe> {
  private borrowed = false;
  private readonly refusal: Refusal = {};
  private readonly retainedTabs?: ContinuationTabPool<ChromiumTab>;
  constructor(private readonly profile: ChromiumProfile, private readonly email: string, private readonly modeId?: string,
    persistContinuationTabs = false) {
    super(signal => launchChromium(profile, signal));
    if (persistContinuationTabs) this.retainedTabs = new ContinuationTabPool<ChromiumTab>(4);
  }
  session(continuation?: DriverContinuation) {
    const telemetry = emptyTelemetry();
    return new ChromiumSession(this.profile, this.email, this.modeId, async () => {
      const first = !this.borrowed;
      this.borrowed = true;
      const host = await this.borrow();
      if (first) telemetry.browserLaunches++;
      return host;
    }, telemetry, this.refusal, this.retainedTabs, continuation);
  }
  async close() {
    try {
      await this.retainedTabs?.close();
    } finally {
      await super.close();
    }
  }
}

function emptyTelemetry(): BrowserTelemetry {
  return { browserLaunches: 0, httpRequests: 0, encodedBytes: 0, observedTabs: 0 };
}

export class ChromiumSession extends HostedPageSession<CdpPipe, ChromiumTab> {
  readonly continuationTabReuse = true as const;
  readonly continuationTabPersistence?: true;
  private metricsEnabled = false;
  constructor(profile: ChromiumProfile, email: string, modeId?: string, borrow?: () => Promise<CdpPipe>,
    private readonly telemetry = emptyTelemetry(), refusal: Refusal = {},
    retainedTabs?: ContinuationTabPool<ChromiumTab>, continuation?: ContinuationTabIdentity) {
    super(email, modeId, async signal => {
      const host = await launchChromium(profile, signal);
      telemetry.browserLaunches++;
      return host;
    }, borrow, refusal, retainedTabs, continuation);
    if (retainedTabs) this.continuationTabPersistence = true;
  }
  enableMetrics() { this.metricsEnabled = true; }
  metrics() { return { ...this.telemetry }; }
  protected createTab(pipe: CdpPipe) {
    return ChromiumTab.create(pipe, { email: this.email, refusal: this.refusal });
  }
  protected async onTabOpen(tab: ChromiumTab) {
    await tab.setTelemetry(this.metricsEnabled ? this.telemetry : undefined);
  }
}

let batch: ChromiumBatch | undefined;
if (import.meta.main) await driverMain(continuation => {
  if (batch) return batch.session(continuation);
  const env = chromiumBinding.parse(process.env);
  const profile = {
    executable: env.GEMINATION_CHROME_BIN, profileDir: env.GEMINATION_BROWSER_PROFILE_DIR,
    headless: env.GEMINATION_BROWSER_HEADLESS === "1", requireOwned: env.GEMINATION_BROWSER === "ego-lite",
    proxy: browserProxyFromEnv(env),
  };
  if (process.env.GEMINATION_DRIVER_CONTROL !== "parallel-v1") {
    return new ChromiumSession(profile, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
  }
  batch = new ChromiumBatch(profile, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID,
    process.env.GEMINATION_DRIVER_CROSS_TURN_CHROMIUM_TAB_REUSE === "1");
  return batch.session(continuation);
}, async () => batch?.close());
