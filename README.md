# PaceGate

[简体中文](README.zh-CN.md)

PaceGate is a TypeScript library for agent hosts. It keeps model selection stable within an active conversation, adjusts reasoning effort when supported, and coordinates planning, isolated execution, and verification for tasks that need them.

## Quickstart

From a checkout with Node.js 22+ and pnpm installed:

```sh
pnpm install
pnpm example
```

The [local demo](examples/minimal-agent/demo.ts) shows read-only clarification, a side question that preserves the plan, a confirmed plan handed to a worker, and a verification checkpoint. It uses simulated turns and needs no API credentials. Run `pnpm check` for the repository checks.

## Compare against your own Codex

With an installed, signed-in Codex CLI, run either scenario using a model available to your account:

```sh
pnpm compare small YOUR_MODEL
pnpm compare planning YOUR_MODEL
```

Both groups start from the same files and run the same acceptance command. The local HTML report shows the verdict, timings, requested model and effort, reported usage, and file diffs. The planning scenario replays a scripted conversation. See the [sample report and custom repository instructions](examples/codex-comparison/README.md).

## How it works

Agent turns can change files or start tools, so retrying a prompt in a different model may repeat side effects. Switching models within a session can also reduce prompt-cache reuse.

- **Session lifecycle.** PaceGate can suggest read-only clarification, pass a confirmed plan to a fresh worker, and decide whether a checkpoint or independent sign-off is warranted.
- **Compute policy.** The policy adjusts supported reasoning effort or variants within a thread. Model tier changes are evaluated at fresh session boundaries against the host's available model catalog.
- **Verification.** L0 skips extra checks. L1 checks workspace artifacts and can request targeted rework. L2 adds an independent audit and a user acceptance step.
- **Decision backend.** Local rules can handle common signals without a model call. Hosts can add a local decider or the [optional Cloudflare Worker](cloud/).

## Embed in an agent host

Start with [the host factory](packages/core/host-adapter.ts) and the [adapter contract](packages/shared/contracts.ts). Supply your host's authorization callbacks for chat and admin routes, enforce read-only mode in the execution sandbox, and provide worker sessions and workspace isolation. Call the lifecycle hooks before dispatch and after completion. For an end-to-end reference, see the [local demo](examples/minimal-agent/demo.ts).

## Research and roadmap

The [offline evaluator](packages/shared/thinking-eval.ts) implements overthinking and underthinking metrics inspired by [OptimalThinkingBench](https://arxiv.org/abs/2508.13141) and includes baseline gain. The current repository includes illustrative evaluation inputs.

[FrugalGPT](https://arxiv.org/abs/2305.05176) informs quality-gated escalation, [RouteLLM](https://arxiv.org/abs/2406.18665) informs preference-based routing, and [LLMRouterBench](https://aclanthology.org/2026.findings-acl.1881/) informs routing evaluation. Multi-provider benchmark reports, workspace-aware model escalation, and routing calibrated on real acceptance and rework outcomes are roadmap items.

## License

[Apache-2.0](LICENSE)
