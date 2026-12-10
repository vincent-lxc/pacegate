# Compare Codex with and without PaceGate

Install the repository dependencies and sign in to your local Codex CLI. The runner prints the CLI version, requested model and source snapshot before running. It uses Codex's normal authentication and configuration with explicit per-turn model and sandbox options. Codex calls may incur usage charges and send task context to your configured provider.

```sh
pnpm compare small YOUR_MODEL
pnpm compare planning YOUR_MODEL
```

Both cases retain independent workspace copies and write `report.html` and `report.json` to the private temporary directory printed in the terminal. Open the HTML file in a browser. The first task fixes a conversion. The second replays a two-turn request with planning and confirmation. Press Ctrl+C to stop and write a report for the recorded progress.

## Sample report

The values in this example are illustrative.

| Measurement | Direct Codex | PaceGate + Codex |
| --- | --- | --- |
| Acceptance command | Passed | Passed |
| Total | 12.4 s | 17.2 s |
| Time in Codex calls | 11.9 s | 16.1 s |
| Calls | Direct, direct | Read-only planning, worker |
| Input tokens | 2,600 | 2,900 |
| Cached input tokens | 1,100 | 0 |
| Output tokens | 530 | 640 |

The HTML report also shows the workspace diff, individual replies and lifecycle events. It adapts from two columns to one on narrow screens.

## Run on a repository

Save a config locally and pass its path to `pnpm compare`:

```json
{
  "title": "Fix duration rounding",
  "repository": "/absolute/path/to/project",
  "model": "YOUR_MODEL",
  "turns": ["Fix duration rounding and preserve the existing timestamp format."],
  "check": ["node", "--test"],
  "reverse": false
}
```

The runner archives the committed Git `HEAD`, so commit the intended starting files before testing. Untracked files, local edits, dependency installs, and submodule contents are outside the snapshot. The acceptance command runs directly on the local machine after each run. Use a command you trust, and keep the acceptance test outside the writable workspace if it must be independent of agent edits. Use a repository, Codex configuration and provider you trust. Reports can contain source diffs and agent responses, so review them before sharing.

Set `reverse` to flip the order in a second run. The report uses the token counts emitted by Codex, labels models and effort by CLI request, and omits cost estimates because account pricing can vary. It cannot reset provider-side caches. A single pair of runs describes that task and configuration.

This example uses the lifecycle engine, a local rule-based decider, and the Codex CLI adapter. The local decider recognizes explicit planning and confirmation wording. To exercise model-tier selection, supply `workerModels` with policy-matching model IDs that your account can access. Both groups still start from `model`. There is no live interactive round trip: both groups receive the configured turn sequence in order. Workspace write access is restricted through the Codex sandbox; planning and independent audits request read-only mode.
