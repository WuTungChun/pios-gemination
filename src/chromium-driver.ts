import { CdpPipe, type ChromiumLaunch } from "./cdp-pipe.ts";
import { ChromiumTab } from "./cdp-tab.ts";
import { chromiumBinding, dedicatedDirectory } from "./chromium-settings.ts";
import { driverMain, type BrowserTelemetry } from "./page-driver.ts";
import { checkedProfile, HostedBrowserBatch, HostedPageSession } from "./page-session.ts";
import { browserProxyFromEnv } from "./browser-proxy.ts";

// ego lite opens only a profile that 'provider login' prepared.
export type ChromiumProfile = ChromiumLaunch & { readonly requireOwned: boolean };

function launchChromium(profile: ChromiumProfile, signal: AbortSignal) {
  const { profileDir, executable, requireOwned } = profile;
  const directory = checkedProfile(() => dedicatedDirectory(profileDir, executable, { requireOwned }));
  return CdpPipe.launch({ ...profile, profileDir: directory }, signal);
}

export class ChromiumBatch extends HostedBrowserBatch<CdpPipe> {
  private borrowed = false;
  constructor(private readonly profile: ChromiumProfile, private readonly email: string, private readonly modeId?: string) {
    super(signal => launchChromium(profile, signal));
  }
  session() {
    const telemetry = emptyTelemetry();
    return new ChromiumSession(this.profile, this.email, this.modeId, async () => {
      const first = !this.borrowed;
      this.borrowed = true;
      const host = await this.borrow();
      if (first) telemetry.browserLaunches++;
      return host;
    }, telemetry);
  }
}

function emptyTelemetry(): BrowserTelemetry {
  return { browserLaunches: 0, httpRequests: 0, encodedBytes: 0, observedTabs: 0 };
}

export class ChromiumSession extends HostedPageSession<CdpPipe, ChromiumTab> {
  private metricsEnabled = false;
  constructor(profile: ChromiumProfile, email: string, modeId?: string, borrow?: () => Promise<CdpPipe>,
    private readonly telemetry = emptyTelemetry()) {
    super(email, modeId, async signal => {
      const host = await launchChromium(profile, signal);
      telemetry.browserLaunches++;
      return host;
    }, borrow);
  }
  enableMetrics() { this.metricsEnabled = true; }
  metrics() { return { ...this.telemetry }; }
  protected createTab(pipe: CdpPipe) {
    return ChromiumTab.create(pipe, { email: this.email, refusal: this.refusal }, this.metricsEnabled ? this.telemetry : undefined);
  }
}

let batch: ChromiumBatch | undefined;
if (import.meta.main) await driverMain(() => {
  if (batch) return batch.session();
  const env = chromiumBinding.parse(process.env);
  const profile = {
    executable: env.GEMINATION_CHROME_BIN, profileDir: env.GEMINATION_BROWSER_PROFILE_DIR,
    headless: env.GEMINATION_BROWSER_HEADLESS === "1", requireOwned: env.GEMINATION_BROWSER === "ego-lite",
    proxy: browserProxyFromEnv(env),
  };
  if (process.env.GEMINATION_DRIVER_CONTROL !== "parallel-v1") {
    return new ChromiumSession(profile, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
  }
  batch = new ChromiumBatch(profile, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
  return batch.session();
}, async () => batch?.close());
