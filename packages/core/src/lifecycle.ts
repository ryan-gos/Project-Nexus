import { LifecycleError, type ModuleState } from "@nexus/contracts";

export const KernelStates = [
  "created",
  "initializing",
  "initialized",
  "starting",
  "running",
  "stopping",
  "stopped",
  "failed",
] as const;

export type KernelState = (typeof KernelStates)[number];

const KERNEL_TRANSITIONS: Record<KernelState, readonly KernelState[]> = {
  created: ["initializing", "stopped"],
  initializing: ["initialized", "failed"],
  initialized: ["starting", "stopping", "failed"],
  starting: ["running", "failed"],
  running: ["stopping", "failed"],
  stopping: ["stopped", "failed"],
  stopped: [],
  failed: ["stopping"],
};

export type LifecycleListener = (from: KernelState, to: KernelState, reason?: string) => void;

export class LifecycleMachine {
  private current: KernelState = "created";
  private readonly listeners: LifecycleListener[] = [];

  get state(): KernelState {
    return this.current;
  }

  canTransition(to: KernelState): boolean {
    return KERNEL_TRANSITIONS[this.current].includes(to);
  }

  transition(to: KernelState, reason?: string): void {
    if (!this.canTransition(to)) {
      throw new LifecycleError(`Invalid kernel state transition: ${this.current} -> ${to}`, {
        details: { from: this.current, to },
      });
    }
    const from = this.current;
    this.current = to;
    for (const listener of this.listeners) listener(from, to, reason);
  }

  onChange(listener: LifecycleListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }
}

const MODULE_TRANSITIONS: Record<ModuleState, readonly ModuleState[]> = {
  registered: ["initializing", "stopping", "failed"],
  initializing: ["initialized", "failed"],
  initialized: ["starting", "stopping", "failed"],
  starting: ["active", "failed"],
  active: ["stopping", "failed"],
  stopping: ["stopped", "failed"],
  stopped: [],
  failed: ["stopping", "stopped"],
};

export function canTransitionModule(from: ModuleState, to: ModuleState): boolean {
  return MODULE_TRANSITIONS[from].includes(to);
}

export function assertModuleTransition(moduleId: string, from: ModuleState, to: ModuleState): void {
  if (!canTransitionModule(from, to)) {
    throw new LifecycleError(`Invalid module state transition for "${moduleId}": ${from} -> ${to}`, {
      moduleId,
      details: { moduleId, from, to },
    });
  }
}
