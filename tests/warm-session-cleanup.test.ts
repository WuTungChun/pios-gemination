import { expect, test } from "bun:test";
import { HostedPageSession, type PageTab } from "../src/page-session.ts";

class FixtureTab implements PageTab {
  closed = 0;
  constructor(private readonly fail: boolean) {}
  async navigate(_url: string) {}
  async snapshot() { return {}; }
  async close() {
    this.closed++;
    if (this.fail) throw new Error("fixture close failed");
  }
}

class FixtureSession extends HostedPageSession<{ close(): Promise<void> }, FixtureTab> {
  constructor(readonly tab: FixtureTab) {
    const host = { async close() {} };
    super("test@example.com", undefined, async () => host, async () => host);
  }
  protected async createTab() { return this.tab; }
}

test("borrowed session does not conceal a failed tab cleanup", async () => {
  const tab = new FixtureTab(true);
  const session = new FixtureSession(tab);
  const options = { signal: AbortSignal.timeout(2000), timeout: 2000 };
  await session.connect(options);
  await session.repl('const t = await openTab("about:blank"); try { await closeTab(t); } catch {}', options);
  await expect(session.close()).rejects.toThrow("fixture close failed");
  expect(tab.closed).toBe(1);
});

test("borrowed session accounts for already closed tabs without closing twice", async () => {
  const tab = new FixtureTab(false);
  const session = new FixtureSession(tab);
  const options = { signal: AbortSignal.timeout(2000), timeout: 2000 };
  await session.connect(options);
  await session.repl('const t = await openTab("about:blank"); await closeTab(t);', options);
  await session.close();
  expect(tab.closed).toBe(1);
});
