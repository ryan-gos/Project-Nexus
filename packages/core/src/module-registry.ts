import { ConflictError, ModuleError, MODULE_ID_PATTERN, ValidationError, type NexusModule } from "@nexus/contracts";

export function validateModuleDefinition(module: NexusModule): void {
  if (module === undefined || module === null || module.descriptor === undefined || module.descriptor === null) {
    throw new ValidationError("Module must declare a descriptor");
  }
  const descriptor = module.descriptor;
  if (typeof descriptor.id !== "string" || !MODULE_ID_PATTERN.test(descriptor.id)) {
    throw new ValidationError(`Invalid module id "${String(descriptor.id)}"`, {
      details: { moduleId: descriptor.id },
    });
  }
  if (typeof descriptor.version !== "string" || descriptor.version.trim().length === 0) {
    throw new ValidationError(`Module "${descriptor.id}" must declare a version`, {
      details: { moduleId: descriptor.id },
    });
  }
  if (descriptor.dependencies !== undefined) {
    if (!Array.isArray(descriptor.dependencies)) {
      throw new ValidationError(`Module "${descriptor.id}" dependencies must be an array`, {
        details: { moduleId: descriptor.id },
      });
    }
    if (new Set(descriptor.dependencies).size !== descriptor.dependencies.length) {
      throw new ValidationError(`Module "${descriptor.id}" lists duplicate dependencies`, {
        details: { moduleId: descriptor.id },
      });
    }
    if (descriptor.dependencies.includes(descriptor.id)) {
      throw new ModuleError(`Module "${descriptor.id}" cannot depend on itself`, {
        details: { moduleId: descriptor.id },
      });
    }
  }
}

export class ModuleRegistry {
  private readonly modules = new Map<string, NexusModule>();

  register(module: NexusModule): void {
    validateModuleDefinition(module);
    const { id, dependencies = [] } = module.descriptor;
    if (this.modules.has(id)) {
      throw new ConflictError(`Module "${id}" is already registered`, { details: { moduleId: id } });
    }
    for (const dependency of dependencies) {
      if (!this.modules.has(dependency)) {
        throw new ModuleError(`Module "${id}" depends on "${dependency}", which is not registered`, {
          details: { moduleId: id, dependency },
        });
      }
    }
    this.modules.set(id, module);
  }

  has(id: string): boolean {
    return this.modules.has(id);
  }

  get(id: string): NexusModule | undefined {
    return this.modules.get(id);
  }

  require(id: string): NexusModule {
    const module = this.modules.get(id);
    if (module === undefined) {
      throw new ModuleError(`Module "${id}" is not registered`, { moduleId: id });
    }
    return module;
  }

  list(): NexusModule[] {
    return [...this.modules.values()];
  }

  ids(): string[] {
    return [...this.modules.keys()];
  }

  /** Deterministic topological order; ties keep registration order. */
  resolveOrder(): NexusModule[] {
    const ordered: NexusModule[] = [];
    const marks = new Map<string, "visiting" | "visited">();

    const visit = (id: string, trail: string[]): void => {
      const mark = marks.get(id);
      if (mark === "visited") return;
      if (mark === "visiting") {
        const index = trail.indexOf(id);
        const cycle = [...(index >= 0 ? trail.slice(index) : trail), id];
        throw new ModuleError(`Dependency cycle detected: ${cycle.join(" -> ")}`, {
          details: { cycle },
        });
      }
      const module = this.modules.get(id);
      if (module === undefined) {
        throw new ModuleError(`Module "${id}" is not registered`, { details: { moduleId: id } });
      }
      marks.set(id, "visiting");
      for (const dependency of module.descriptor.dependencies ?? []) {
        visit(dependency, [...trail, id]);
      }
      marks.set(id, "visited");
      ordered.push(module);
    };

    for (const id of this.modules.keys()) visit(id, []);
    return ordered;
  }

  clear(): void {
    this.modules.clear();
  }
}
