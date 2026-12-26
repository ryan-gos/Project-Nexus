# ADR-001: Contracts-first monorepo and one-way dependency direction

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D3

## Context

Nexus composes agents, providers and workspaces, so vendor and runtime concerns must not leak into
shared types. Boundaries must be testable in isolation and enforceable mechanically, not by review
alone.

## Decision

- Use npm workspaces with four packages: `@nexus/contracts`, `@nexus/infrastructure`, `@nexus/core`,
  `@nexus/cli` (`package.json` `workspaces: ["packages/*"]`).
- Dependency direction is one-way: `contracts <- infrastructure <- core <- cli`.
- Packages are imported only through their public root (`@nexus/<pkg>`); relative imports must end in
  `.js` and stay inside the package.
- `scripts/lint.mjs` holds the allowed-import matrix (`ALLOWED_INTERNAL`) and enforces
  `dependency-direction`, `import-boundary`, `import-extension`, `undeclared-dependency`,
  `external-dependency`, `self-import` and `unknown-package`.
- Package `tsconfig.json` `references` mirror the allowed imports.

## Consequences

- `@nexus/contracts` has no internal or Node-built-in imports and holds no state or I/O.
- `@nexus/core` cannot import a concrete database driver or vendor SDK.
- Adding a package or edge requires an accepted ADR, an update to `scripts/lint.mjs` and to
  `docs/architecture/module-boundaries.md` in the same change.
- Deep imports into `src/`/`dist/` are rejected by lint.
