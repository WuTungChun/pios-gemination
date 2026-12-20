import { once } from "node:events";
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readAsideProgram } from "./aside-program.ts";

// A Gemini web mode as the account's model picker lists it. A request may name
// one of its thinking levels; a reply lists the levels of the mode it checked.
const webMode = { id: z.string().regex(/^[a-f0-9]{16}$/), label: z.string().min(1) };
const conversation = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  turns: z.number().int().min(1).max(128),
});
const requestSchema = z.object({
  prompt: z.string().min(1),
  turnNonce: z.string().regex(/^gm-[a-f0-9]{32}$/).optional(),
  allowResend: z.boolean(),
  minSendIntervalMs: z.number().int().nonnegative(),
  browserTimeoutMs: z.number().int().min(30_000).max(1_800_000).optional(),
  cooldownPath: z.string().min(1),
  webModel: z.object({ ...webMode, thinking: z.string().min(1).optional() }).strict().optional(),
  listModels: z.boolean().optional(),
  includeConversation: z.boolean().optional(),
  includeMetrics: z.boolean().optional(),
  continuation: conversation.extend({ replyHash: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
});
const replySchema = z.object({
  text: z.string().min(1),
  models: z.array(z.object({ ...webMode, thinking: z.array(z.string().min(1)).optional() }).strict()).min(1).optional(),
  conversation: conversation.optional(),
  resumable: z.literal(false).optional(),
});
const replyPrefix = "GEMINATION_REPLY/1 ";
const historyPrefix = "GEMINATION_HISTORY/1 ";
const resendFrame = "GEMINATION_RESEND/1";
const continueFrame = "GEMINATION_CONTINUE/1";
const waitForSendFrame = "GEMINATION_WAIT_FOR_SEND/1";
const recheckCooldownFrame = "GEMINATION_RECHECK_COOLDOWN/1";
const cooldownFrame = "GEMINATION_COOLDOWN/1";
const submitPrefix = "GEMINATION_SUBMIT/1 ";
const submitStatus = new RegExp("^" + submitPrefix + "([0-2])(?: ([a-z_]+))?$");
const pageReason = /^(?:account_unavailable|account_mismatch|expected_new_chat|empty_response|browser_timeout|browser_login_required|google_sorry|google_sorry_cooldown|web_model_mismatch|conversation_mismatch|aside_scripts_blocked)$/;

// An error that is none of the page's reasons still reaches the client as
// browser_session_failed. The page names the step it stopped at, and the
// driver reports that step with the error's own name and message on standard
// error, which the gateway keeps out of its logs because it can hold page data.
const failurePrefix = "GEMINATION_FAILURE/1 ";
const failureNameLimit = 64;
const failureMessageLimit = 500;
const failureDetail = z.strictObject({
  step: z.string().min(1).max(64),
  name: z.string().min(1).max(failureNameLimit).optional(),
  message: z.string().max(failureMessageLimit),
  // The comparison behind a conversation_mismatch, from a fixed vocabulary.
  check: z.string().regex(/^[a-z_]{1,48}$/).optional(),
});
export type FailureDetail = z.infer<typeof failureDetail>;

// Cleanup runs in the page's session after a request fails. It also prints the
// step and comparison the page keeps for a conversation_mismatch.
const cleanupCode = `
  try { await globalThis.gemination?.cancel(); }
  finally {
    if (globalThis.gemination?.googleSorry === true) console.log(${JSON.stringify(cooldownFrame)});
    const mismatch = globalThis.gemination?.mismatch;
    if (mismatch) console.log(${JSON.stringify(failurePrefix)} + JSON.stringify({
      step: String(mismatch.step), name: "Error", message: "conversation_mismatch", check: String(mismatch.check),
    }));
  }`;

// Errors can come from another realm, so their fields are read, not their class.
export function failureFrom(step: string, error: unknown): FailureDetail {
  const { name, message } = typeof error === "object" && error !== null ? error as { name?: unknown; message?: unknown } : {};
  return {
    step,
    ...(typeof name === "string" && name ? { name: name.slice(0, failureNameLimit) } : {}),
    message: (typeof message === "string" ? message : String(error)).slice(0, failureMessageLimit),
  };
}

// Return the tab count with terminal submit errors, too. Aside may return
// only the exception when a REPL call throws.
const submitCode = (step: string) => `{
  const gemination = globalThis.gemination;
  let failure;
  try {
    if (!await ${step}) console.log(${JSON.stringify(continueFrame)});
  } catch (error) {
    failure = ${pageReason}.test(error?.message) ? error.message : "browser_session_failed";
    if (error?.picker) console.log(${JSON.stringify(failurePrefix)} + JSON.stringify({
      step: "open_picker", name: "PickerTimeout", message: JSON.stringify(error.picker),
    }));
    else if (failure === "browser_session_failed") console.log(${JSON.stringify(failurePrefix)} + JSON.stringify({
      step: String(gemination.step),
      name: typeof error?.name === "string" && error.name ? error.name.slice(0, ${failureNameLimit}) : undefined,
      message: (typeof error?.message === "string" ? error.message : String(error)).slice(0, ${failureMessageLimit}),
    }));
  }
  console.log(${JSON.stringify(submitPrefix)} + gemination.navigations + (failure ? " " + failure : ""));
}`;

// Keep the previous default for older gateways. Aside stops each REPL call
// at 120 s, whereas a dedicated Chromium session has no such limit.
const defaultBrowserTimeout = 120_000;
const asideLimit = 120_000;
const shutdownMargin = 5_000;
// A replacement's Send must follow the host's cooldown read within this time.
// Host and page share the machine clock.
const cooldownFreshness = 1_000;
// Exit status for a reply that did not finish in time; the gateway answers 504.
const timeoutExit = 124;
// Exit status when Google showed its unusual-traffic page; the gateway stops the account for a cooldown.
const sorryExit = 75;
// Exit status when another gateway's shared cooldown blocks a send.
const networkCooldownExit = 76;
// Exit status when the page could not check the requested web model and sent nothing.
const modelMismatchExit = 65;
const exitCodes: Record<string, number> = {
  browser_timeout: timeoutExit, google_sorry: sorryExit, google_sorry_cooldown: networkCooldownExit, web_model_mismatch: modelMismatchExit,
  conversation_mismatch: 66, aside_scripts_blocked: 67, browser_login_required: 77,
};

export class BrowserDriverError extends Error {
  // A conversation_mismatch gains its detail after the page's cleanup call.
  constructor(message: string, readonly exitCode = 1, public detail?: FailureDetail) {
    super(message);
  }
}

export function pageFailure(reason = "", detail?: FailureDetail): BrowserDriverError {
  const code = pageReason.test(reason) ? reason : "browser_session_failed";
  return new BrowserDriverError(code, exitCodes[code] ?? 1, code === "browser_session_failed" ? detail : undefined);
}

// A conversation_mismatch the driver itself finds, with the step and comparison.
function driverMismatch(step: string, check: string): BrowserDriverError {
  return new BrowserDriverError("conversation_mismatch", exitCodes.conversation_mismatch,
    { step, name: "Error", message: "conversation_mismatch", check });
}

// The page's one description of an error that is none of its reasons.
function reportedFailure(lines: readonly string[]): FailureDetail | undefined {
  const frames = lines.filter(line => line.startsWith(failurePrefix));
  if (frames.length !== 1) return undefined;
  let frame: unknown;
  try {
    frame = JSON.parse(frames[0]!.slice(failurePrefix.length));
  } catch {
    return undefined;
  }
  const detail = failureDetail.safeParse(frame);
  return detail.success ? detail.data : undefined;
}

// Go owns the record and the HTTP retry deadline. Another gateway can write
// the record while the browser prepares a chat.
// Go writes RFC3339Nano with seconds, including when the fraction is absent.
const cooldownRecord = z.object({
  until: z.iso.datetime({ offset: true }).regex(/T\d{2}:\d{2}:/),
  code: z.string().nullish(),
});

async function sharedCooldownActive(path: string): Promise<boolean> {
  try {
    const { until } = cooldownRecord.parse(JSON.parse(await readFile(path, "utf8")));
    const expiry = Date.parse(until);
    return !Number.isFinite(expiry) || expiry > Date.now();
  } catch (error) {
    // An absent record permits a send. An unreadable record stops it.
    return !(error instanceof Error && "code" in error && error.code === "ENOENT");
  }
}

export interface ReplOptions {
  readonly signal: AbortSignal;
  readonly timeout: number;
}

export type BrowserTelemetry = {
  browserLaunches: number;
  httpRequests: number;
  encodedBytes: number;
  observedTabs: number;
};

export interface BrowserSession {
  readonly email: string;
  readonly modeId?: string;
  readonly dedicatedProfile?: true;
  readonly continuationTabReuse?: true;
  readonly continuationTabPersistence?: true;
  enableMetrics?(): void;
  metrics?(): BrowserTelemetry;
  retainContinuationTab?(identity: { readonly id: string; readonly turns: number; readonly replyHash: string }): boolean;
  connect(options: ReplOptions): Promise<void>;
  repl(code: string, options: ReplOptions): Promise<string[]>;
  close(): Promise<void>;
}

// A sibling can be preparing while a refusal is being returned to the
// gateway. Close this window before the gateway writes its cooldown file.
type BatchState = { refused?: true };

export async function runDriver(request: z.infer<typeof requestSchema>, upstream: AbortSignal, session: BrowserSession,
  onSent?: () => void, batch: BatchState = {}) {
  const { prompt, minSendIntervalMs, cooldownPath, webModel, listModels, continuation, includeConversation } = request;
  const allowResend = request.allowResend && !continuation && !onSent;
  const defaultModeId = webModel ? undefined : session.modeId;
  const pageProgram = readAsideProgram();
  upstream.throwIfAborted();

  const stop = new AbortController();
  let timedOut = false;
  const budget = request.browserTimeoutMs ?? defaultBrowserTimeout;
  const driverTimeout = (session.dedicatedProfile ? budget : Math.min(budget, asideLimit)) - shutdownMargin;
  const driverDeadline = Date.now() + driverTimeout;
  const deadline = setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, driverTimeout);
  const cancel = () => stop.abort();
  upstream.addEventListener("abort", cancel, { once: true });
  const options = { signal: stop.signal, timeout: driverTimeout };

  const repl = (code: string, callOptions = options) => session.repl(code, callOptions);
  let navigations = 0;
  let protectedSession = false;
  async function submitStep(step: string, program = ""): Promise<"done" | "resume" | "waiting" | "recheck" | "history"> {
    const lines = await repl(program + submitCode(step));
    const status = lines.find(line => line.startsWith(submitPrefix))?.match(submitStatus);
    if (!status) throw new BrowserDriverError("missing_verified_browser_submit");
    navigations = Number(status[1]);
    if (status[2]) {
      const detail = reportedFailure(lines);
      const failure = pageFailure(status[2], detail);
      if (detail?.step === "open_picker" && detail.name === "PickerTimeout") failure.detail = detail;
      throw failure;
    }
    if (lines.includes("GEMINATION_SNAPSHOT/1")) protectedSession = true;
    const previous = lines.filter(line => line.startsWith(historyPrefix));
    if (previous.length) {
      if (!protectedSession || !continuation || !program || previous.length !== 1 || !lines.includes(continueFrame) ||
          lines.includes(waitForSendFrame) || lines.includes(recheckCooldownFrame)) throw driverMismatch("verify_history", "history_frame");
      let text: unknown;
      try { text = JSON.parse(previous[0].slice(historyPrefix.length)); }
      catch { throw driverMismatch("verify_history", "history_text"); }
      if (typeof text !== "string") throw driverMismatch("verify_history", "history_text");
      if (createHash("sha256").update(text, "utf8").digest("hex") !== continuation.replyHash) throw driverMismatch("verify_history", "history_hash");
      return "history";
    }
    if (lines.includes(recheckCooldownFrame)) {
      if (!lines.includes(continueFrame) || lines.includes(waitForSendFrame)) throw new BrowserDriverError("missing_verified_browser_submit");
      return "recheck";
    }
    if (lines.includes(waitForSendFrame)) {
      if (!lines.includes(continueFrame)) throw new BrowserDriverError("missing_verified_browser_submit");
      return "waiting";
    }
    return lines.includes(continueFrame) ? "resume" : "done";
  }

  async function send(program = ""): Promise<boolean> {
    let prepared = await submitStep("gemination.prepare()", program);
    if (prepared === "history") prepared = await submitStep("gemination.prepare(true)");
    if (prepared === "resume") return false;
    if (prepared !== "done") throw new BrowserDriverError("missing_verified_browser_submit");
    for (;;) {
      stop.signal.throwIfAborted();
      // The page may click a replacement's Send only until this read goes
      // stale. Its second starts before the file read and parse.
      const freshUntil = Date.now() + cooldownFreshness;
      const cooldown = await sharedCooldownActive(cooldownPath) || batch.refused === true;
      const result = await submitStep(`gemination.submit(${cooldown}, ${freshUntil})`);
      if (result === "recheck") {
        if (cooldown) throw pageFailure("google_sorry_cooldown");
        continue;
      }
      if (result !== "waiting") return result === "done";
      if (cooldown) throw pageFailure("google_sorry_cooldown");
      // Keep the same editor. The next dispatch must re-read the machine-wide
      // cooldown, since it may have changed while the button was unavailable.
      await Bun.sleep(200);
    }
  }

  let pageStarted = false;
  let pageSettled = false;
  let confirmedSorry = false;
  let failure: unknown;
  try {
    if (request.includeMetrics) session.enableMetrics?.();
    await session.connect(options);
    // Aside refuses a whole cell, string literals included, when its source
    // calls a module (`import(`, `require(`, also with a comment before the
    // parenthesis) or starts a line with `import `, so a prompt quoting code
    // would never send. In JSON text these characters occur only inside a
    // string, where each \u escape reads as the same character: no `(` or `/`
    // starts a call or a comment, and no line or paragraph separator starts a
    // line.
    const input = JSON.stringify({
      email: session.email, dedicatedProfile: session.dedicatedProfile, continuationTabReuse: session.continuationTabReuse,
      persistContinuationTab: session.continuationTabPersistence,
      prompt, turnNonce: request.turnNonce, allowResend, minSendIntervalMs, webModel, listModels,
      defaultModeId, continuation, includeConversation, driverDeadline, parallel: onSent ? true : undefined,
    }).replace(/[(/\u2028\u2029]/g, character => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
    pageStarted = true;
    // Only data serialized by JSON.stringify is inserted in the program's input declaration.
    if (!(await send("const request = " + input + ";\n" + pageProgram + "\n"))) {
      throw new BrowserDriverError("missing_verified_browser_submit");
    }
    // Record a conservative send time only after the page confirms dispatch.
    let lastSend = performance.now();
    onSent?.();
    let lines = await repl("await gemination.finish();");
    let sends = 1;
    // The page asks for one resend in a new chat when Gemini kept no trace of the first send.
    if (lines.includes(resendFrame)) {
      if (protectedSession) throw pageFailure("aside_scripts_blocked");
      if (!allowResend) throw driverMismatch("read_reply", "resend_not_allowed");
      if (await sharedCooldownActive(cooldownPath)) {
        lines = await repl("await gemination.finish(true);");
      } else {
        if (await send()) {
          lastSend = performance.now();
          sends++;
        }
        lines = await repl("await gemination.finish();");
      }
    }
    const replies = lines.filter(line => line.startsWith(replyPrefix));
    if (replies.length !== 1) throw new BrowserDriverError("missing_verified_browser_reply");
    const reply = replySchema.parse(JSON.parse(replies[0].slice(replyPrefix.length)));
    if (session.continuationTabPersistence === true && reply.conversation && reply.resumable !== false) {
      session.retainContinuationTab?.({
        ...reply.conversation,
        replyHash: createHash("sha256").update(reply.text, "utf8").digest("hex"),
      });
    }
    const lastSendAgeMs = Math.floor(performance.now() - lastSend);
    pageSettled = true;
    return { ...reply, sends, lastSendAgeMs, ...(request.includeMetrics ? {
      telemetry: { navigations, ...session.metrics?.() },
    } : {}) };
  } catch (error) {
    failure = error;
    if (error instanceof BrowserDriverError && error.exitCode === sorryExit) {
      // The page has already run its cleanup before returning this status.
      // Preserve the confirmed network cooldown even at the driver deadline.
      batch.refused = true;
      confirmedSorry = true;
      pageSettled = true;
      throw error;
    }
    if (timedOut) throw new BrowserDriverError("browser_timeout", timeoutExit);
    throw error;
  } finally {
    clearTimeout(deadline);
    if (!onSent) console.error("navigations=" + navigations);
    upstream.removeEventListener("abort", cancel);
    if (pageStarted && !pageSettled) {
      // A failed request may still own its picker and tabs. Cleanup has its
      // own deadline so it can also finish after a client disconnect.
      const cleanup = AbortSignal.timeout(6_000);
      try {
        const status = await repl(cleanupCode, { signal: cleanup, timeout: 6_000 });
        confirmedSorry = status.includes(cooldownFrame);
        // The page names the step and comparison behind its conversation_mismatch.
        if (failure instanceof BrowserDriverError && failure.message === "conversation_mismatch" && !failure.detail) {
          failure.detail = reportedFailure(status);
        }
      } catch {
        // A disconnected Aside session can no longer accept a cleanup command.
      }
    }
    try {
      await session.close();
    } finally {
      if (confirmedSorry) {
        batch.refused = true;
        throw pageFailure("google_sorry");
      }
    }
  }
}

// One child belongs to one gateway account lease. Only replies may overlap.
// The gateway waits for sent (or a terminal frame) before admitting another
// submission, and owns spacing, rate limits and the shared cooldown record.
const controlId = z.number().int().positive();
const parallelFrame = z.union([
  z.strictObject({ id: controlId, cancel: z.literal(true) }),
  z.strictObject({ id: controlId, request: z.unknown() }),
]);

export type DriverContinuation = { readonly id: string; readonly turns: number; readonly replyHash: string };

async function parallelMain(createSession: (continuation?: DriverContinuation) => BrowserSession, closeBatch?: () => Promise<void>) {
  const pipe = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const active = new Map<number, { stop: AbortController; done: Promise<void> }>();
  const batch: BatchState = {};
  const closed = Promise.withResolvers<void>();
  let lastId = 0;
  let submitting: number | undefined;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    for (const turn of active.values()) turn.stop.abort();
    closed.resolve();
  };
  const failed = () => { process.exitCode = 1; stop(); };
  const write = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\n");
  pipe.on("close", stop);
  pipe.on("error", failed);
  process.stdout.on("error", failed);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  pipe.on("line", line => {
    if (stopping) return;
    try {
      const frame = parallelFrame.parse(JSON.parse(line));
      const { id } = frame;
      if ("cancel" in frame) {
        active.get(id)?.stop.abort();
        return;
      }
      if (id <= lastId) return failed(); // Never replay a submission.
      lastId = id;
      if (batch.refused) {
        write({ id, exit: networkCooldownExit });
        return;
      }
      const input = requestSchema.safeParse(frame.request);
      if (!input.success || submitting || active.size >= 3) {
        write({ id, exit: 1 });
        return;
      }
      submitting = id;
      const controller = new AbortController();
      const done = Promise.resolve().then(async () => {
        let terminal;
        try {
          const reply = await runDriver(input.data, controller.signal, createSession(input.data.continuation), () => {
            submitting = undefined;
            write({ id, sent: true });
          }, batch);
          terminal = { id, reply };
        } catch (error) {
          terminal = { id, exit: error instanceof BrowserDriverError ? error.exitCode : 1 };
          if (terminal.exit === sorryExit) batch.refused = true;
        }
        if (submitting === id) submitting = undefined;
        active.delete(id);
        write(terminal);
      }).catch(failed);
      active.set(id, { stop: controller, done });
    } catch {
      // Do not expose input, diagnostics or page data on a broken pipe.
      failed();
    }
  });
  try {
    await closed.promise;
    pipe.close();
    process.stdin.pause();
    await Promise.all([...active.values()].map(turn => turn.done));
    await closeBatch?.();
  } catch {
    failed();
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export async function driverMain(createSession: (continuation?: DriverContinuation) => BrowserSession, closeBatch?: () => Promise<void>): Promise<void> {
  if (process.env.GEMINATION_DRIVER_CONTROL === "parallel-v1") return parallelMain(createSession, closeBatch);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  // The gateway keeps its input pipe open after the JSON line. EOF also
  // signals cancellation when the parent exits without sending a signal.
  const pipe = process.env.GEMINATION_DRIVER_CONTROL === "stdin"
    ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : undefined;
  pipe?.once("close", cancel);
  try {
    const input = pipe
      ? JSON.parse((await once(pipe, "line", { signal: stop.signal }))[0])
      : await Bun.stdin.json();
    const request = requestSchema.parse(input);
    const reply = await runDriver(request, stop.signal, createSession(request.continuation));
    process.stdout.write(JSON.stringify(reply));
  } catch (error) {
    if (error instanceof BrowserDriverError && error.detail) console.error("failure=" + JSON.stringify(error.detail));
    console.error(error instanceof BrowserDriverError ? error.message : "browser_driver_failed");
    process.exitCode = error instanceof BrowserDriverError ? error.exitCode : 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    if (pipe) {
      pipe.off("close", cancel);
      pipe.close();
      process.stdin.pause();
    }
  }
}
