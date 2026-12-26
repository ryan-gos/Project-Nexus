# Wave 02-C C2 — Kernel composition of ProviderRuntime

Decision record: [ADR-019](../architecture/adr/ADR-019-kernel-provider-runtime-composition.md).
Scope: `packages/core/src/kernel.ts`, `packages/core/src/composition.ts` (new),
`packages/core/src/index.ts`, `packages/core/test/composition.test.ts` (new).
`provider-runtime.ts` is unchanged (C3 owns it).

## Public API additions (additive)

| Symbol | Where | Notes |
| --- | --- | --- |
| `NexusKernel.providerRuntime: ProviderRuntime` | `packages/core/src/kernel.ts` | Always constructed; registry = `kernel.providers`, logger child `nexus.provider-runtime`, kernel diagnostics/metrics |
| `KernelOptions.providerRuntime?: boolean` | `packages/core/src/kernel.ts` | Default `false`; `true` registers the runtime under `nexus.core.providerRuntime` at construction |
| `createKernelComposition(options?: KernelOptions): NexusKernel` | `packages/core/src/composition.ts` | Convenience: constructs a kernel with `providerRuntime: true` |
| `getProviderRuntime(kernel: NexusKernel): ProviderRuntime` | `packages/core/src/composition.ts` | Registered service if present, otherwise `kernel.providerRuntime` |

`packages/core/src/kernel.ts` exports are unchanged (`KernelOptions`, `ModuleHealth`,
`KernelHealth`, `NexusKernel`), so the Wave 02-B additive guard passes. `createProviderRuntimeModule`
remains exported and is not auto-registered.

## Why service publication is opt-in

Wave 02-B tests assert that a default-constructed kernel does **not** have
`nexus.core.providerRuntime` before `createProviderRuntimeModule` initializes, and that the
module's own runtime is returned after init. Publishing by default would change those
expectations, so `providerRuntime` defaults to `false` while the runtime object is always
available at `kernel.providerRuntime` and always disposed on stop.

## Lifecycle sequence

```
new NexusKernel({ providerRuntime?: true })
  construct services, providers, providerRuntime
  if providerRuntime === true: services.register("nexus.core.providerRuntime", providerRuntime)

initialize()  modules init (dependency order)         [no runtime module row]
start()       modules start (dependency order)
stop()        modules stop+dispose (reverse order)
              providerRuntime.disposeAll()             [once; idempotent]
              state -> stopped, emit nexus.core.kernel.stopped
              if any stop/dispose/disposeAll error: diagnostics capture + throw
              aggregate NexusError(NEXUS_LIFECYCLE, details.errors)

stop() from "created"
              providerRuntime.disposeAll()
              state -> stopped, emit nexus.core.kernel.stopped
              aggregate error path same as above

stop() from "stopped" -> no-op
```

Adapter dispose failures are aggregated by `ProviderRuntime.disposeAll()` into one
`ProviderError` (`NEXUS_PROVIDER`, category `provider-failed`, `details.failures`); the kernel
pushes that error into its stop `errors` array, so it appears alongside module failures in the
`NEXUS_LIFECYCLE` aggregate and the kernel still ends `stopped`.

## Test map (`packages/core/test/composition.test.ts`)

| Test | Verifies |
| --- | --- |
| exposes a kernel-owned ProviderRuntime and publishes the service only when opted in | field always present; default key free; opt-in key registered with identical instance |
| keeps the same service instance before and after initialize/start/stop | service retrieval across lifecycle states |
| creates, lists and invokes adapters through the real ProviderRegistry | runtime works with `kernel.providers`; refreshModels/listModels/invoke |
| stops and disposes modules before disposing provider adapters and adds no module rows | ordering `stop:demo, dispose:demo, dispose:adapter`; modules/health unchanged; no runtime module |
| disposes all adapters exactly once across a double stop | idempotent dispose |
| disposes adapters created after construction when stopped from the created state | created -> stopped path |
| aggregates adapter dispose failures into the stop error and still reaches stopped | NEXUS_LIFECYCLE aggregate contains NEXUS_PROVIDER error; diagnostics captured; stays stopped |
| aggregates module stop failures and adapter dispose failures together | errors ordered `NEXUS_MODULE`, `NEXUS_PROVIDER` |
| createKernelComposition enables the service and getProviderRuntime resolves it | helper composition root |
| keeps createProviderRuntimeModule available as an explicit, non-default composition mode | module wrapper unchanged, not default, disposes on stop |

## Verification commands

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/core/test/*.test.ts
npm run verify
npm run format
```
