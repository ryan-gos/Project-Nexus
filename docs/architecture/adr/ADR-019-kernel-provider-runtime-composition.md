# ADR-019: Kernel-owned ProviderRuntime composition

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-C (Platform Core, C2)
- **Contract:** none (no contract shape or version change)
- **Related:** [ADR-007](./ADR-007-explicit-lifecycle.md), [ADR-016](./ADR-016-provider-runtime-service.md)

## Context

ADR-016 introduced `ProviderRuntime` and an optional `createProviderRuntimeModule(runtime)`
wrapper, but the kernel did not own a runtime. Consumers had to construct one, register the
module and rely on the module lifecycle to publish `nexus.core.providerRuntime` and dispose
adapters. Wave 02-C needs a formal composition root: the kernel should expose a provider
runtime, publish it under `nexus.core.providerRuntime`, and dispose adapters in a verified
order relative to module shutdown, without breaking the Wave 02-A/02-B additive API and test
baseline.

Existing tests constrain default construction: `tests/wave-02b-provider-runtime.test.ts`
asserts that a fresh kernel has no `nexus.core.providerRuntime` service before the module
wrapper initializes (and registers its own service under that key afterwards), and
`packages/core/test/provider-runtime-service.test.ts` asserts the module-registered runtime
identity. Registering the kernel-owned runtime under that key by default would break both.

## Decision

1. **Kernel-owned runtime, always constructed.** `NexusKernel` exposes
   `readonly providerRuntime: ProviderRuntime`, constructed in the constructor with
   `{ registry: this.providers, logger: this.logger.child({}, "nexus.provider-runtime"),
   diagnostics: this.diagnostics, metrics: this.metrics }`. `ProviderRegistry` satisfies the
   structural `ProviderRuntimeRegistry`; no new package/dependency is added.
2. **Service publication is opt-in via `KernelOptions.providerRuntime?: boolean` (default
   `false`).** When `true`, the constructor registers the kernel-owned runtime under
   `PROVIDER_RUNTIME_SERVICE_KEY` (`"nexus.core.providerRuntime"`) before returning, so it is
   retrievable before and after `initialize()`/`start()`/`stop()` and identical to
   `kernel.providerRuntime`. The default is `false` only to preserve the Wave 02-B test
   baseline described above; `createKernelComposition(options?)` in
   `packages/core/src/composition.ts` turns the option on and is the recommended composition
   root. `getProviderRuntime(kernel)` returns the registered service when present, otherwise
   `kernel.providerRuntime`.
3. **No default NexusModule.** The runtime is composed by constructor + service registration +
   shutdown hook, not by a module, so module lists, events, health rows and
   `kernel.modules.ids()` are unchanged. `createProviderRuntimeModule(runtime)` remains
   available (not deprecated) for custom placement of another runtime; its `init` still skips
   registration when the key is already taken.
4. **Shutdown ordering.** `kernel.stop()` stops/disposes modules in reverse dependency order,
   then calls `this.providerRuntime.disposeAll()` exactly once, then transitions to
   `stopped` and emits `nexus.core.kernel.stopped`. `stop()` from `created` also disposes
   adapters created after construction before reaching `stopped`. Repeated `stop()` is a
   no-op (`disposeAll` clears its adapter map before disposing, so it is idempotent as well).
5. **Error path.** `disposeAll()` failures (it aggregates per-adapter failures into one
   `ProviderError`) are normalized with `toNexusError`, pushed into the existing stop
   `errors` array and captured in diagnostics, exactly like module stop failures. The kernel
   still reaches `stopped`, and `stop()` throws the existing aggregate `NexusError` with
   code `NEXUS_LIFECYCLE` and serialized `details.errors` including the provider error.
6. **Additive only.** No existing kernel field, method or option is removed or renamed;
   `packages/core/src/kernel.ts` exports are unchanged (the option is a member of
   `KernelOptions`). New helpers live in `packages/core/src/composition.ts`, re-exported from
   `@nexus/core`. No events, contract versions or packages change.

## Consequences

- Callers can use `kernel.providerRuntime` directly, or opt in to the kernel-owned service
  with `new NexusKernel({ providerRuntime: true })` / `createKernelComposition()`.
- Adapters are guaranteed to be disposed after modules have stopped and before the kernel
  reports `stopped`; failures do not leave the kernel in a non-terminal state.
- Default kernel behavior and all existing tests remain byte-for-byte compatible; a future
  wave may flip the default to `true` once the Wave 02-B module tests are superseded by a new
  ADR.
- Two composition modes coexist: kernel-owned default runtime (opt-in service publication)
  and explicit `createProviderRuntimeModule(runtime)` for custom runtime placement.
