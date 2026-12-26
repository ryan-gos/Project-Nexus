import { NexusKernel } from "./kernel.js";
import { PROVIDER_RUNTIME_SERVICE_KEY, type ProviderRuntime } from "./provider-runtime.js";
import { registerSessionComposition, type CompositionOptions } from "./session-composition.js";

/**
 * Creates a kernel with kernel-owned ProviderRuntime composition enabled
 * (ADR-019): the runtime is constructed and published under
 * `nexus.core.providerRuntime` from construction, and is disposed on stop
 * after modules stop/dispose. Equivalent to
 * `new NexusKernel({ ...options, providerRuntime: true })`.
 *
 * Additive session wiring (ADR-021): when `sessionStore` or `database` is
 * supplied, the SQLite session store module is registered under
 * `nexus.core.sessions` (with `migrateSessions` defaulting to `true` for a
 * `database`). Without session inputs the composition is unchanged.
 */
export function createKernelComposition(options: CompositionOptions = {}): NexusKernel {
  const { sessionStore, database, migrateSessions, sessions, providerEvents, ...kernelOptions } = options;
  const kernel = new NexusKernel({ ...kernelOptions, providerRuntime: kernelOptions.providerRuntime ?? true });
  registerSessionComposition(kernel, { sessionStore, database, migrateSessions, sessions, providerEvents });
  return kernel;
}

/**
 * Returns the ProviderRuntime published by the kernel: the service registered
 * under `nexus.core.providerRuntime` when present, otherwise the kernel-owned
 * `kernel.providerRuntime` instance.
 */
export function getProviderRuntime(kernel: NexusKernel): ProviderRuntime {
  return kernel.services.tryGet<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY) ?? kernel.providerRuntime;
}
