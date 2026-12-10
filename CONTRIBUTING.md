# Contributing to PaceGate

Thank you for your interest in contributing to **PaceGate**!

## Development Setup

Requirements:
- Node.js `>= 22` (runs native `.ts` files directly with `--experimental-strip-types` / built-in TS stripping)
- `pnpm@10.x`

```bash
pnpm install
pnpm check
```

`pnpm check` runs:
1. `oxlint --deny-warnings` across `cloud`, `packages`, `examples`, and `tests`
2. TypeScript checks (`tsconfig.server.json`, `tsconfig.ui.json`, and `@pacegate/cloud`)
3. Vitest suites (`tests/shared`, `tests/core`, `tests/react-ui`, `cloud/test`)
4. Zero-cloud standalone demo (`node examples/minimal-agent/demo.ts`)

## Architectural Rules

- **`packages/shared/` must remain runtime-agnostic**: import only `zod` and sibling `packages/shared/` modules. Never import `node:*` or reference browser DOM globals (`window`, `document`).
- **Keep `erasableSyntaxOnly: true` compatible**: avoid TypeScript `enum`, `namespace`, or parameter properties so Node 22+ executes `.ts` modules directly without a build step.
- **No host-specific secrets or environment IDs**: keep `cloud/wrangler.example.jsonc` as a placeholder template and accept host-specific policies/endpoints via adapter injection (`createPaceGateHost`, `defaultPolicy`).

## Pull Request Checklist

- [ ] Added or updated unit tests covering changed behavior.
- [ ] `pnpm check` passes locally with zero warnings or errors.
- [ ] Public APIs and wire contracts include concise doc comments.
