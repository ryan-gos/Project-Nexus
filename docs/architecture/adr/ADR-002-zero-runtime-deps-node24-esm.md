# ADR-002: Zero runtime dependencies, Node.js >= 24, ESM, erasable TypeScript

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D1, D2

## Context

The foundation must build deterministically and audit cleanly without native modules or external
services, and tests should run without a build step or test framework dependency.

## Decision

- Root `package.json`: `"type": "module"`, `engines.node >= 24.0.0`, dev dependencies limited to
  `typescript ~5.9.3` and `@types/node ^24.0.0`. No runtime dependencies in any package.
- `tsconfig.base.json`: `strict`, `noImplicitOverride`, `noFallthroughCasesInSwitch`,
  `verbatimModuleSyntax`, `erasableSyntaxOnly`, `isolatedModules`, `module`/`moduleResolution`
  `NodeNext`, declarations + source maps; project references with `tsc -b` emit `dist/`.
- Node built-ins only: `node:sqlite`, `node:crypto`, `node:fs`, `node:path`, `node:test`.
- Tests execute TypeScript directly via Node 24 native type stripping (`scripts/test.mjs` spawns
  `node --test` on `packages/*/test/**/*.test.ts`); the CLI executes built output.
- `scripts/lint.mjs` enforces `runtime-dependency` and `external-dependency`;
  `erasableSyntaxOnly` forbids `enum`, `namespace`, parameter properties and `import =`.

## Consequences

- No CJS-only or native-addon libraries without a superseding ADR.
- Named exports only; type-only imports use `import type`; relative imports use `.js`.
- Node 24 is a hard runtime floor (also required by `node:sqlite`).
