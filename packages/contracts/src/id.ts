export function createId(prefix?: string): string {
  const id = globalThis.crypto.randomUUID();
  return prefix === undefined ? id : `${prefix}_${id}`;
}
