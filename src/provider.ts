import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { openAbkitLogin } from "./abkit-login.ts";
import { abkitBinding, abkitDataDirectory, findAbkitHost, type AbkitBinding } from "./abkit-settings.ts";
import { asideBinding, browserEnvironment, selectEnvironment } from "./aside-environment.ts";
import { browserKind, type BrowserOptions, type ChromiumBinding, chromiumBinding, chromiumOptions, dedicatedDirectory, unsafeProfileLocation } from "./chromium-settings.ts";
import { openBoundBrowserLogin, openGeminiLoginWindow } from "./browser-launcher.ts";
import { browserProxyEnvironment } from "./browser-proxy.ts";
import { parseProviderPoolStatus, prepareProviderPool, readProviderPool } from "./provider-pool.ts";
import { ensureDirSecure, resolveConfigDir } from "./config.ts";
import { apiRoot, defaultPort, runProviderConnect, runProviderLaunch } from "./provider-clients.ts";
import { runProviderMcpStdio, runProviderRelayWorker } from "./provider-mcp.ts";
import { ensureGatewayBinary, ProviderError } from "./provider-release.ts";
import { runProviderRelayCommand } from "./provider-relay.ts";

const usage = "Usage: gemination provider serve [--pool <file> | --browser <kind>] [--port <port>] | validate --pool <file> | login [--pool <file> --account <id> | --browser <kind>] | pool-status [<base-url>] | build-browser | omp [<base-url>] | connect [<target>] [--write|--remove] | launch <claude|codex|opencode|agy> [--model <id>] [--dry-run] [-- ...args] | mcp-stdio [<base-url>] | relay [status|install|uninstall|build]";
const gatewaySource = join(import.meta.dir, "..", "providers", "gemini-web2api-go");
const browserFilename = process.platform === "win32" ? "browser-gateway.exe" : "browser-gateway";
const stockOsEnv = ["PATH", "SystemRoot", "WINDIR", "TMPDIR", "TEMP", "TMP", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const;
const goOsEnv = [...stockOsEnv, "HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CACHE_HOME", "GOCACHE", "GOMODCACHE", "GOPATH", "GOTELEMETRY"] as const;
// The browser gateway validates its traffic and token settings at startup.
const gatewaySettingsEnv = [
  "GEMINATION_ERROR_REPLY_RETRY_DELAY", "GEMINATION_ERROR_REPLY_LIMIT", "GEMINATION_ERROR_REPLY_COOLDOWN",
  "GEMINATION_GOOGLE_SORRY_COOLDOWN", "GEMINATION_MIN_SEND_INTERVAL",
  "GEMINATION_CONTEXT_WINDOW", "GEMINATION_MAX_OUTPUT_TOKENS",
  "GEMINATION_BROWSER_TIMEOUT_MS", "GEMINATION_MAX_CONCURRENT_PER_ACCOUNT",
  "GEMINATION_MAX_PROMPT_BYTES", "GEMINATION_CONTEXT_COMPACTION",
  "GEMINATION_CONTINUATION_TTL", "GEMINATION_STREAM_KEEPALIVE", "GEMINATION_BROWSER_IDLE_TTL", "GEMINATION_BROWSER_TELEMETRY",
] as const;
const memoryCaptureEnv = ["OMATION_MEMORY_WRITER", "OMATION_MEMORY_CWD", "OMATION_MEMORY_AGENT_DIR", "CODEX_HOME", "OMO_AGENT_DIR"] as const;

type BrowserBinding = ChromiumBinding | AbkitBinding | {
  readonly GEMINATION_ASIDE_BIN: string;
  readonly GEMINATION_ASIDE_PROFILE: string;
  readonly GEMINATION_GOOGLE_ACCOUNT: string;
  readonly GEMINATION_ASIDE_MODE_ID?: string;
};

interface ProviderOptions extends BrowserOptions {
  readonly subArgs: readonly string[];
  readonly port?: number;
  readonly configDir?: string;
  readonly profile?: string;
  readonly pool?: string;
  readonly account?: string;
  readonly write?: boolean;
  readonly remove?: boolean;
  readonly dryRun?: boolean;
  readonly model?: string;
  readonly target?: string;
  readonly output?: string;
  readonly noMcpMerge?: boolean;
  readonly taskFile?: string;
  readonly passthroughArgs?: readonly string[];
}

// ABKit takes its host as --browser-bin and its data dir as
// --browser-profile-dir; the profile in it is GEMINATION_ABKIT_PROFILE.
function readAbkitBinding(dir: string, options: BrowserOptions): AbkitBinding {
  if (hasProxySettings(options) || options.browserHeadless !== undefined || process.env.GEMINATION_BROWSER_HEADLESS !== undefined ||
      process.env.GEMINATION_BROWSER_PROFILE_DIR !== undefined || process.env.GEMINATION_ASIDE_PROFILE !== undefined) {
    throw new ProviderError("ABKit takes --browser-bin, --browser-profile-dir (its data dir) and GEMINATION_ABKIT_PROFILE; proxy, headless, Aside and Chromium profile settings do not apply.");
  }
  const executable = findAbkitHost(options.browserBin ?? process.env.GEMINATION_ABKIT_BIN);
  if (!executable) throw new ProviderError("Install ABKit (https://stencil.so/abkit.sh) or name its ABHost with --browser-bin / GEMINATION_ABKIT_BIN.");
  const dataDir = options.browserProfileDir ?? process.env.GEMINATION_ABKIT_DATA_DIR ?? join(dir, "abkit-data");
  const binding = abkitBinding.safeParse({
    GEMINATION_BROWSER: "abkit", GEMINATION_ABKIT_BIN: resolve(executable), GEMINATION_ABKIT_DATA_DIR: dataDir,
    GEMINATION_ABKIT_PROFILE: process.env.GEMINATION_ABKIT_PROFILE ?? "gemination",
    GEMINATION_GOOGLE_ACCOUNT: process.env.GEMINATION_GOOGLE_ACCOUNT, GEMINATION_ASIDE_MODE_ID: process.env.GEMINATION_ASIDE_MODE_ID,
    ...(unsafeProfileLocation() ? { GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: "1" } : {}),
  });
  if (!binding.success) {
    throw new ProviderError("Invalid ABKit binding. Set GEMINATION_GOOGLE_ACCOUNT to the account email, an absolute data dir, and a GEMINATION_ABKIT_PROFILE of letters, digits, _ and -.");
  }
  return binding.data;
}

function readBrowserBinding(dir: string, options: BrowserOptions): BrowserBinding | undefined {
  if ((options.browser ?? process.env.GEMINATION_BROWSER) === "abkit") {
    const binding = readAbkitBinding(dir, options);
    return { ...binding, GEMINATION_ABKIT_DATA_DIR: abkitDataDirectory(binding.GEMINATION_ABKIT_DATA_DIR) };
  }
  const kind = browserKind(options);
  const profile = process.env.GEMINATION_ASIDE_PROFILE;
  const account = process.env.GEMINATION_GOOGLE_ACCOUNT;
  if (kind) {
    if (profile !== undefined) throw new ProviderError("Choose either GEMINATION_ASIDE_PROFILE or a Chromium --browser, not both.");
    if (!asideBinding.shape.GEMINATION_GOOGLE_ACCOUNT.safeParse(account).success) throw new ProviderError("GEMINATION_GOOGLE_ACCOUNT must be the account email address.");
    const browser = chromiumOptions(dir, options);
    const binding = chromiumBinding.safeParse({ GEMINATION_BROWSER: kind, GEMINATION_CHROME_BIN: browser.executable,
      GEMINATION_BROWSER_PROFILE_DIR: browser.profileDir, GEMINATION_BROWSER_HEADLESS: browser.headless,
      GEMINATION_GOOGLE_ACCOUNT: account, GEMINATION_ASIDE_MODE_ID: process.env.GEMINATION_ASIDE_MODE_ID,
      ...browserProxyEnvironment(browser.proxy),
      // The driver repeats the profile check on every request with the same setting.
      ...(unsafeProfileLocation() ? { GEMINATION_ALLOW_UNSAFE_PROFILE_LOCATION: "1" } : {}) });
    if (!binding.success) throw new ProviderError("Invalid Chromium binding. Check GEMINATION_ASIDE_MODE_ID and the dedicated browser settings.");
    return { ...binding.data, GEMINATION_BROWSER_PROFILE_DIR: dedicatedDirectory(browser.profileDir, browser.executable, { requireOwned: kind === "ego-lite" }) };
  }
  if (hasProxySettings(options)) throw new ProviderError("Proxy binding requires an explicit Chromium --browser; Aside and the stock gateway do not support these settings.");
  if (options.browserBin !== undefined || options.browserProfileDir !== undefined || options.browserHeadless !== undefined ||
      process.env.GEMINATION_BROWSER_HEADLESS !== undefined || process.env.GEMINATION_BROWSER_PROFILE_DIR !== undefined) {
    throw new ProviderError("Choose --browser / GEMINATION_BROWSER for Chromium gateway settings.");
  }
  if (profile === undefined && account === undefined) return undefined;
  if (!profile || !account) {
    throw new ProviderError("Set both GEMINATION_ASIDE_PROFILE and GEMINATION_GOOGLE_ACCOUNT for browser mode.");
  }
  const profileResult = asideBinding.shape.GEMINATION_ASIDE_PROFILE.safeParse(profile);
  if (!profileResult.success) throw new ProviderError("GEMINATION_ASIDE_PROFILE must be a valid Aside profile ID.");
  const accountResult = asideBinding.shape.GEMINATION_GOOGLE_ACCOUNT.safeParse(account);
  if (!accountResult.success) throw new ProviderError("GEMINATION_GOOGLE_ACCOUNT must be the account email address.");
  const mode = asideBinding.shape.GEMINATION_ASIDE_MODE_ID.safeParse(process.env.GEMINATION_ASIDE_MODE_ID);
  if (!mode.success) throw new ProviderError("GEMINATION_ASIDE_MODE_ID must be a Gemini menu mode ID.");
  const aside = Bun.which(process.env.GEMINATION_ASIDE_BIN ?? "aside");
  if (!aside) throw new ProviderError("Install Aside on PATH or set GEMINATION_ASIDE_BIN to its executable.");
  return {
    GEMINATION_ASIDE_BIN: resolve(aside),
    GEMINATION_ASIDE_PROFILE: profileResult.data,
    GEMINATION_GOOGLE_ACCOUNT: accountResult.data,
    ...(mode.data === undefined ? {} : { GEMINATION_ASIDE_MODE_ID: mode.data }),
  };
}

function hasProxySettings(options: BrowserOptions): boolean {
  return options.proxyServer !== undefined || options.proxyUsernameEnv !== undefined || options.proxyPasswordEnv !== undefined ||
    ["GEMINATION_BROWSER_PROXY_SERVER", "GEMINATION_BROWSER_PROXY_USERNAME", "GEMINATION_BROWSER_PROXY_PASSWORD"].some(name => process.env[name] !== undefined);
}

function checkPoolOptions(options: ProviderOptions): void {
  if (options.browser !== undefined || options.browserBin !== undefined || options.browserProfileDir !== undefined ||
      options.browserHeadless !== undefined || hasProxySettings(options) ||
      ["GEMINATION_BROWSER", "GEMINATION_CHROME_BIN", "GEMINATION_BROWSER_PROFILE_DIR", "GEMINATION_BROWSER_HEADLESS",
        "GEMINATION_GOOGLE_ACCOUNT", "GEMINATION_ASIDE_PROFILE", "GEMINATION_ASIDE_BIN", "GEMINATION_ASIDE_MODE_ID",
        "GEMINATION_ABKIT_BIN", "GEMINATION_ABKIT_DATA_DIR", "GEMINATION_ABKIT_PROFILE"].some(name => process.env[name] !== undefined)) {
    throw new ProviderError("A provider pool owns its account, browser and proxy bindings. Remove single-account flags and GEMINATION_BROWSER/ASIDE/GOOGLE_ACCOUNT settings.");
  }
}

function browserGatewayIsExecutable(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true && Boolean(Bun.which(path));
}

function browserGateway(directory: string, port: number, binding: BrowserBinding) {
  const binary = join(directory, browserFilename);
  if (!browserGatewayIsExecutable(binary)) {
    throw new ProviderError("Browser gateway is missing or not executable. Run 'bun run provider build-browser' with the same config directory.");
  }
  const driver = join(import.meta.dir, !("GEMINATION_BROWSER" in binding) ? "aside-driver.ts"
    : binding.GEMINATION_BROWSER === "abkit" ? "abkit-driver.ts" : "chromium-driver.ts");
  if (!statSync(driver, { throwIfNoEntry: false })?.isFile()) {
    throw new ProviderError("Browser driver missing. Use a complete Gemination checkout.");
  }
  ensureDirSecure(directory);
  return {
    cmd: [binary, "--port", String(port)],
    env: {
      ...browserEnvironment(),
      GEMINATION_MAX_CONCURRENT_PER_ACCOUNT: "2",
      ...selectEnvironment(gatewaySettingsEnv),
      ...selectEnvironment(memoryCaptureEnv),
      GEMINATION_PROJECT_CWD: process.cwd(),
      ...binding,
      GEMINATION_DRIVER_BUN: process.execPath,
      GEMINATION_DRIVER_PATH: driver,
    },
  };
}

async function stockGateway(directory: string, port: number) {
  ensureDirSecure(directory);
  const binary = await ensureGatewayBinary(directory);
  const config = join(gatewaySource, "config.json");
  const database = join(directory, "gateway.db");
  // Only explicitly scoped credentials belong to this gateway. In particular an
  // unrelated SQL_DSN or API_KEY in the user's environment must not select its backend.
  return {
    cmd: [binary, "--config", config, "--port", String(port), "--db", database],
    env: {
      ...selectEnvironment(stockOsEnv),
      ADMIN_TOKEN: process.env.GEMINATION_PROVIDER_ADMIN_TOKEN?.trim() || randomBytes(32).toString("hex"),
    },
  };
}

async function waitForChild(child: Pick<Bun.Subprocess, "kill" | "exited">): Promise<number> {
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", terminate);
  process.on("SIGTERM", terminate);
  try {
    return await child.exited;
  } finally {
    process.off("SIGINT", terminate);
    process.off("SIGTERM", terminate);
  }
}

async function servePool(dir: string, port: number, filename: string, key: string): Promise<void> {
  const directory = join(dir, "provider");
  const binary = join(directory, browserFilename);
  if (!browserGatewayIsExecutable(binary)) throw new ProviderError("Browser gateway is missing or not executable. Run 'bun run provider build-browser' with the same config directory.");
  const config = await readProviderPool(filename);
  const pool = prepareProviderPool(config, dir, { claimProfiles: true });
  for (const member of pool.members) {
    if (!statSync(member.driverPath, { throwIfNoEntry: false })?.isFile()) throw new ProviderError("Browser driver missing. Use a complete Gemination checkout.");
  }
  ensureDirSecure(directory);
  const payload = JSON.stringify(pool.bootstrap) + "\n";
  console.log(`Starting Gemination pool ${config.id} (${pool.members.length} accounts) on http://127.0.0.1:${port}/v1`);
  const child = Bun.spawn([binary, "--port", String(port)], {
    cwd: directory,
    env: { ...browserEnvironment(), GEMINATION_MAX_CONCURRENT_PER_ACCOUNT: "2", ...selectEnvironment(gatewaySettingsEnv),
      ...selectEnvironment(memoryCaptureEnv), GEMINATION_PROJECT_CWD: process.cwd(), API_KEY: key,
      GEMINATION_POOL_BOOTSTRAP: "stdin", GEMINATION_DRIVER_BUN: process.execPath },
    stdin: "pipe", stdout: "ignore", stderr: "inherit",
  });
  const exited = waitForChild(child);
  try {
    child.stdin.write(payload);
    await child.stdin.flush();
    await child.stdin.end();
  } catch {
    child.kill("SIGTERM");
    await exited;
    throw new ProviderError("Could not deliver the private provider pool bootstrap.");
  }
  process.exitCode = await exited;
}

async function serveGateway(dir: string, port: number, options: ProviderOptions): Promise<void> {
  const key = process.env.GEMINATION_PROVIDER_API_KEY?.trim();
  if (!key) throw new ProviderError("Set GEMINATION_PROVIDER_API_KEY for the local gateway and its clients.");
  const pool = options.pool ?? process.env.GEMINATION_PROVIDER_POOL;
  if (pool !== undefined) {
    if (!pool.trim()) throw new ProviderError("GEMINATION_PROVIDER_POOL / --pool requires a configuration file.");
    checkPoolOptions(options);
    await servePool(dir, port, pool, key);
    return;
  }
  const binding = readBrowserBinding(dir, options);
  const directory = join(dir, "provider");
  const gateway = binding ? browserGateway(directory, port, binding) : await stockGateway(directory, port);
  console.log(`Starting Gemination provider on http://127.0.0.1:${port}/v1`);
  const child = Bun.spawn(gateway.cmd, {
    cwd: directory, env: { ...gateway.env, API_KEY: key }, stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  process.exitCode = await waitForChild(child);
}

async function poolStatus(baseUrl: string): Promise<void> {
  const key = process.env.GEMINATION_PROVIDER_API_KEY?.trim();
  if (!key) throw new ProviderError("Set GEMINATION_PROVIDER_API_KEY to inspect the provider pool.");
  let response: Response;
  try {
    response = await fetch(baseUrl + "/pool", {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000), redirect: "error",
    });
  } catch { throw new ProviderError("Cannot reach the provider pool status endpoint."); }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProviderError(`Provider pool status failed (HTTP ${response.status}). Check the API key and that this server is running in pool mode.`);
  }
  // Never print arbitrary error pages, and bound a remote server's response.
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderError("Invalid provider pool status response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > 64 * 1024) throw new ProviderError("Provider pool status response exceeds the size limit.");
      chunks.push(value);
    }
    const result = parseProviderPoolStatus(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError("Invalid provider pool status response.");
  } finally { await reader.cancel().catch(() => {}); }
}

async function buildBrowserGateway(dir: string): Promise<void> {
  const go = Bun.which(process.env.GEMINATION_GO_BINARY ?? "go");
  if (!go) throw new ProviderError("Install Go on PATH or set GEMINATION_GO_BINARY to its executable.");
  const directory = join(dir, "provider");
  ensureDirSecure(directory);
  const buildDir = mkdtempSync(join(directory, ".browser-build-"));
  const output = join(buildDir, browserFilename);
  const target = join(directory, browserFilename);
  try {
    const child = Bun.spawn([resolve(go), "build", "-trimpath", "-buildvcs=false", "-o", output, "."], {
      cwd: join(gatewaySource, "browser"),
      env: {
        ...selectEnvironment(goOsEnv),
        GOTOOLCHAIN: "local", GOENV: "off", GOWORK: "off", GOPROXY: "off", CGO_ENABLED: "0",
      },
      stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
    const code = await waitForChild(child);
    if (code !== 0) throw new ProviderError(`Go browser gateway build failed (exit ${code}).`);
    if (!browserGatewayIsExecutable(output)) throw new ProviderError("Go did not produce an executable browser gateway.");
    if (process.platform !== "win32") chmodSync(output, 0o700);
    renameSync(output, target);
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
  console.log(`Built Gemination browser gateway at ${target}`);
}

export async function runProviderCommand(options: ProviderOptions): Promise<void> {
  const [action, address, ...extra] = options.subArgs;
  const port = options.port ?? defaultPort;
  if (port < 1) throw new ProviderError("The provider requires a port between 1 and 65535.");
  const pool = options.pool ?? process.env.GEMINATION_PROVIDER_POOL;
  if (options.account !== undefined && (action !== "login" || pool === undefined)) throw new ProviderError("--account is supported only with provider login --pool.");
  if (options.pool !== undefined && !["serve", "login", "validate"].includes(action ?? "")) throw new ProviderError("--pool is supported with provider serve, login or validate.");
  if (hasProxySettings(options) && !["serve", "login"].includes(action ?? "") && (options.proxyServer !== undefined || options.proxyUsernameEnv !== undefined || options.proxyPasswordEnv !== undefined)) {
    throw new ProviderError("Proxy flags are supported with provider serve or login.");
  }

  if (action === "connect") {
    const cleanRest = options.subArgs.slice(1).filter((token) => token !== "--remove");
    if (
      cleanRest.length > 2 ||
      options.dryRun ||
      options.model !== undefined ||
      options.output !== undefined ||
      options.noMcpMerge ||
      options.taskFile !== undefined ||
      (options.passthroughArgs?.length ?? 0) > 0
    ) {
      throw new ProviderError(usage);
    }
    const [arg1, arg2] = cleanRest;
    const arg1IsUrl = typeof arg1 === "string" && /^https?:\/\//i.test(arg1);
    const target = options.target ?? (arg1IsUrl ? "all" : arg1);
    const baseUrlArg = arg1IsUrl ? arg1 : arg2;
    if (arg1IsUrl && arg2 !== undefined) throw new ProviderError(usage);
    await runProviderConnect({
      target,
      baseUrlArg,
      port: options.port,
      write: options.write,
      remove: options.remove || options.subArgs.includes("--remove"),
      configDir: options.configDir,
    });
    return;
  }

  if (action === "launch" || action === "wrap") {
    if (
      extra.length > 0 ||
      options.write ||
      options.remove ||
      options.output !== undefined ||
      options.noMcpMerge ||
      options.taskFile !== undefined
    ) {
      throw new ProviderError(usage);
    }
    await runProviderLaunch({
      target: options.target ?? address,
      model: options.model,
      dryRun: options.dryRun,
      port: options.port,
      configDir: options.configDir,
      passthroughArgs: options.passthroughArgs,
    });
    return;
  }

  if (action === "mcp-stdio") {
    if (
      extra.length > 0 ||
      options.write ||
      options.remove ||
      options.dryRun ||
      options.model !== undefined ||
      options.target !== undefined ||
      options.output !== undefined ||
      options.noMcpMerge ||
      options.taskFile !== undefined ||
      (options.passthroughArgs?.length ?? 0) > 0
    ) {
      throw new ProviderError(usage);
    }
    await runProviderMcpStdio({
      baseUrlArg: address,
      port: options.port,
      configDir: options.configDir,
    });
    return;
  }

  if (action === "_relay-worker") {
    if (address || extra.length > 0) throw new ProviderError(usage);
    await runProviderRelayWorker({ taskFile: options.taskFile });
    return;
  }

  if (action === "relay") {
    if (
      extra.length > 0 ||
      options.write ||
      options.remove ||
      options.dryRun ||
      options.model !== undefined ||
      options.taskFile !== undefined ||
      (options.passthroughArgs?.length ?? 0) > 0
    ) {
      throw new ProviderError(usage);
    }
    await runProviderRelayCommand({
      action: address,
      target: options.target,
      output: options.output,
      port: options.port,
      configDir: options.configDir,
      noMcpMerge: options.noMcpMerge,
    });
    return;
  }

  if (
    extra.length ||
    options.write ||
    options.remove ||
    options.dryRun ||
    options.model !== undefined ||
    options.target !== undefined ||
    options.output !== undefined ||
    options.noMcpMerge ||
    options.taskFile !== undefined ||
    (options.passthroughArgs?.length ?? 0) > 0
  ) {
    throw new ProviderError(usage);
  }
  switch (action) {
    case "serve":
      if (address) throw new ProviderError(usage);
      await serveGateway(resolveConfigDir(options), port, options);
      break;
    case "login": {
      if (address || options.port !== undefined) throw new ProviderError(usage);
      const dir = resolveConfigDir(options);
      if (pool !== undefined) {
        checkPoolOptions(options);
        if (!options.account) throw new ProviderError("Select a provider pool login with --account <id>.");
        const prepared = prepareProviderPool(await readProviderPool(pool), dir, { accountId: options.account });
        const member = prepared.members[0]!;
        if (member.abkit) {
          await openAbkitLogin(member.abkit, member.binding.GEMINATION_GOOGLE_ACCOUNT!);
          break;
        }
        if (!member.launch) throw new ProviderError("Pool login supports Chromium accounts. Sign into the configured Aside profile using Aside before serving.");
        console.log(`Opening pool account ${member.id}. Sign into its designated Google account, then close the dedicated browser window.`);
        await openBoundBrowserLogin(member.launch);
        break;
      }
      if ((options.browser ?? process.env.GEMINATION_BROWSER) === "abkit") {
        const binding = readAbkitBinding(dir, options);
        await openAbkitLogin({ executable: binding.GEMINATION_ABKIT_BIN, dataDir: binding.GEMINATION_ABKIT_DATA_DIR, profile: binding.GEMINATION_ABKIT_PROFILE },
          binding.GEMINATION_GOOGLE_ACCOUNT);
        break;
      }
      if (!browserKind(options)) throw new ProviderError("Choose --browser / GEMINATION_BROWSER for a dedicated gateway login.");
      const browser = chromiumOptions(dir, options);
      if (browser.proxy) {
        console.log("Opening the proxy-bound login. Sign into the designated Google account, then close the dedicated browser window.");
        await openBoundBrowserLogin({ ...browser, headless: false });
        break;
      }
      const login = openGeminiLoginWindow(dir, options);
      if (!login.opened) throw new ProviderError("Cannot open the dedicated login window. Check the selected browser and desktop session.");
      console.log(`Sign into only the designated Google account, then quit this dedicated browser: ${login.profileDir}`);
      break;
    }
    case "validate": {
      if (address || options.port !== undefined || !pool?.trim()) throw new ProviderError("Usage: gemination provider validate --pool <file>");
      checkPoolOptions(options);
      const config = await readProviderPool(pool);
      const prepared = prepareProviderPool(config, resolveConfigDir(options));
      console.log(`Provider pool ${config.id}: configuration valid (${prepared.members.length} enabled accounts, max ${config.maxConcurrentPerEgress} per egress).`);
      console.log("Configuration, installed executables and profile isolation checked without opening a browser or changing a profile. Sign-in and model availability are checked when serving.");
      break;
    }
    case "pool-status": {
      const explicit = address ?? process.env.GEMINATION_PROVIDER_BASE_URL?.trim();
      if (explicit && options.port !== undefined) throw new ProviderError("Choose a base URL or --port.");
      await poolStatus(apiRoot(explicit || `http://127.0.0.1:${port}/v1`));
      break;
    }
    case "build-browser":
      if (address || options.port !== undefined) throw new ProviderError(usage);
      await buildBrowserGateway(resolveConfigDir(options));
      break;
    case "omp": {
      const explicit = address ?? process.env.GEMINATION_PROVIDER_BASE_URL?.trim();
      if (explicit && options.port !== undefined) throw new ProviderError("Choose a base URL or --port.");
      const baseUrl = apiRoot(explicit || `http://127.0.0.1:${port}/v1`);
      // Older MCP installations may still have their pre-provider node_modules.
      // Load the registrar and its YAML parser only when a client requests model registration.
      const { registerOmpProvider } = await import("./omp-provider.ts");
      const path = registerOmpProvider(baseUrl);
      console.log(`Gemination provider: ${baseUrl}\nOMP registration: ${path}\nList models: omp models gemination`);
      break;
    }
    default:
      throw new ProviderError(usage);
  }
}

if (import.meta.main) {
  const { runCli } = await import("./cli.ts");
  await runCli(["provider", ...process.argv.slice(2)]);
}
