import { ConflictError, NotFoundError, ValidationError, type ServiceRegistry } from "@nexus/contracts";

export class ServiceContainer implements ServiceRegistry {
  private readonly services = new Map<string, unknown>();

  register<T>(key: string, service: T): void {
    if (key.trim().length === 0) {
      throw new ValidationError("Service key must not be empty");
    }
    if (service === undefined || service === null) {
      throw new ValidationError(`Service "${key}" must not be null or undefined`, { details: { key } });
    }
    if (this.services.has(key)) {
      throw new ConflictError(`Service "${key}" is already registered`, { details: { key } });
    }
    this.services.set(key, service);
  }

  get<T>(key: string): T {
    const service = this.tryGet<T>(key);
    if (service === undefined) {
      throw new NotFoundError(`Service "${key}" is not registered`, { details: { key } });
    }
    return service;
  }

  tryGet<T>(key: string): T | undefined {
    return this.services.get(key) as T | undefined;
  }

  has(key: string): boolean {
    return this.services.has(key);
  }

  unregister(key: string): boolean {
    return this.services.delete(key);
  }

  keys(): string[] {
    return [...this.services.keys()];
  }
}
