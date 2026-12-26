export interface ServiceRegistry {
  register<T>(key: string, service: T): void;
  get<T>(key: string): T;
  tryGet<T>(key: string): T | undefined;
  has(key: string): boolean;
  unregister(key: string): boolean;
  keys(): string[];
}
