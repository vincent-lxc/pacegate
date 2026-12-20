# Trace Benchmark Harness

This directory provides a schema-validated, zero-cloud benchmark harness for comparing **three routing policies** over multi-turn coding agent traces:

1. **Fixed Flagship** — Single flagship model throughout the thread (retains warm prefix cache across turns).
2. **Stateless Mid-Thread Router** — Swaps model tiers mid-thread, invalidating Prompt KV-Caches (`cacheBustEvents`) and counting blind full-prompt retries executed after workspace writes (`dirtyWorkspaceRetryEvents`).
3. **PaceGate Cache-Safe** — Keeps the primary model fixed on `main_thread` turns (Axis A: KV-cache preserved) and performs tier changes only at clean `isolated_worker` / `cascade_worker` boundaries (Axis B).

## Provenance Policy (Strict)

Every trace dataset **must** declare `"provenance": "synthetic" | "real-trace"`:

- **`synthetic`** (default fixture [`sample-synthetic.trace.json`](sample-synthetic.trace.json)): Used strictly to verify the pipeline and accounting math. Outputs always print `[SYNTHETIC FIXTURE — NOT EMPIRICAL BENCHMARK DATA]`. **Never cite synthetic outputs as empirical cost savings or production benchmarks.**
- **`real-trace`**: Requires non-empty `providers` and a `methodology` field documenting how sessions, token counts, pricing snapshots, and completion labels were collected. Metadata is screened against credential-like strings (`sk-`, `ghp_`, `npm_`, `AKIA...`, private keys, `Bearer ...`).

## Usage

```bash
# Default synthetic smoke fixture (Markdown output with SYNTHETIC banner)
pnpm bench:traces

# JSON output
pnpm bench:traces -- --json

# Evaluate your own anonymized real-trace JSON file
node examples/trace-benchmark/run.ts ./path/to/real-traces.json
node examples/trace-benchmark/run.ts ./path/to/real-traces.json --json
```

## Accounting Formula

For each turn with `promptTokens`, `stablePrefixTokens`, and `outputTokens`:

- **Warm cache hit (`cachedTokens = stablePrefixTokens`)**:
  - `uncached = promptTokens - cachedTokens`
  - `cost = (uncached * inputUsdPer1M + cachedTokens * cachedInputUsdPer1M + outputTokens * outputUsdPer1M) / 1e6`
- **Cache bust (mid-thread model swap or clean-boundary worker start)**: `cachedTokens = 0`, so the entire prompt is billed at `inputUsdPer1M`.

The harness also passes session summaries directly into PaceGate's shared `evaluateOptimalThinking()` (`AUC_OAC`, `Score_ut`, `F1_otb`, `gainOverBaseline`) and `benchmarkRouting()` (`Gain@R`, `Gain@B`, `Gap@O`) evaluators.
