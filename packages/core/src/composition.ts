import { NexusKernel, type KernelOptions } from "./kernel.js";
import { PROVIDER_RUNTIME_SERVICE_KEY, type ProviderRuntime } from "./provider-runtime.js";

/**
 * Creates a kernel with kernel-owned ProviderRuntime composition enabled
 * (ADR-019): the runtime is constructed and published under
 * `nexus.core.providerRuntime` from construction, and is disposed on stop
 * after modules stop/dispose. Equivalent to
 * `new NexusKernel({ ...options, providerRuntime: true })`.
 */
export function createKernelComposition(options: KernelOptions = {}): NexusKernel {
  return new NexusKernel({ ...options, providerRuntime: options.providerRuntime ?? true });
}

/**
 * Returns the ProviderRuntime published by the kernel: the service registered
 * under `nexus.core.providerRuntime` when present, otherwise the kernel-owned
 * `kernel.providerRuntime` instance.
 */
export function getProviderRuntime(kernel: NexusKernel): ProviderRuntime {
  return kernel.services.tryGet<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY) ?? kernel.providerRuntime;
}
