# PR #1 offline acceptance evidence

Date: 2026-12-20  
Branch: `pios/reliability-warm-browser-v1`  
Starting PR head: `624a1fc27690b9c5957c52bf6fbad33279d9a52d`  
Baseline: `2024785f00dc93995fa93aae9156cd5ad650fb24`

## Environment

All tools and build outputs were kept under `/tmp/pios-gemination-toolchain`; the repository was cloned to an isolated work directory. No PIOS main-repository files or running Gemination service were used.

| Tool | Version |
| --- | --- |
| Bun | 1.5.0 |
| Node | v24.19.0 |
| Go | go1.27.5 linux/amd64 |
| Rust | rustc 1.100.1 |
| Cargo | cargo 1.100.1 |

The lockfile install completed with `bun install --frozen-lockfile` (116 packages). No GitHub Actions were used.

The offline `bun test tests` run was executed with the Chromium browser binary removed from `PATH`, so browser-gated tests (for example the real-Chromium parallel tab test) were skipped rather than run. Real Chromium usage requires an explicit browser selection and a separate authorized run.

## Offline regression

| Check | Result |
| --- | --- |
| `bun run typecheck` | Passed |
| `bun test tests` | 1231 passed, 29 skipped, 0 failed; 11,786 assertions across 46 files |
| `go test ./...` in `providers/gemini-web2api-go/browser` | Passed |
| `go test -race -run 'TestWarmAccount\|TestSequentialColdDriverStarts\|TestOptionalDriverTelemetry\|TestRuntimeMetricsUseBoundedDurationAndToolCallCounters' ./...` | Passed |
| `cargo test --locked --manifest-path crates/rotation-core/Cargo.toml` | 7 passed, 0 failed |
| `cargo build --locked --release --manifest-path crates/rotation-core/Cargo.toml --bin rotation-core` | Passed |
| `node --experimental-strip-types --check src/aside-page.js` | Passed |

Chromium and proxy tests used local fixtures and loopback interception. The continuation fixture verifies that the Chromium path creates one target for a follow-up, and that a different account shown at the saved URL is rejected before any Send click. The cancellation fixture verifies refusal detection when an owned tab's saved-chat navigation commits after cancellation begins. Existing account, picker, continuation hash, cooldown and no-ambiguous-resend checks remain in place.

## Lifecycle benchmark

Command: `go test -run '^$' -bench '^BenchmarkSequentialAccountLifecycle$' -benchtime=2x -count=5 ./...`

Each `ns/op` sample covers 12 sequential synthetic turns using the same local persistent-driver fixture protocol. `cold_parallel` disables idle reuse; `warm_single_slot` enables a 30-second idle TTL. No Chromium process, Google request, prompt, or live account is included.

| Run | Cold (ms / 12 turns) | Warm (ms / 12 turns) |
| ---: | ---: | ---: |
| 1 | 60.800 | 9.124 |
| 2 | 61.227 | 9.928 |
| 3 | 62.321 | 8.645 |
| 4 | 64.002 | 9.168 |
| 5 | 71.180 | 8.923 |
| Median | 62.321 | 9.124 |

The median fixture result is 6.83× lower elapsed time for the warm case. Driver starts per turn were 1.000 cold and 0.08333 warm; warm reuse was 0.9167 per turn. This is synthetic Go gateway/driver lifecycle overhead only. The five short samples are not a confidence interval and do not establish Chromium or Gemini latency.

## Limits

No real Google account or Gemini request was used. A dedicated disposable browser profile path and explicit test-account authorization were not supplied, so live login, real-browser traffic/latency, and the stop-on-Google-refusal condition remain unverified. Cross-request conversation-tab persistence also remains unimplemented. The PR must remain draft; this evidence does not authorize production-service replacement or activation.
