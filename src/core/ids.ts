/** Short random id with a readable prefix, for example "clip_3f9a1c2b". */
export function newId(prefix: string): string {
  const uuid = globalThis.crypto.randomUUID().replace(/-/g, '');
  return `${prefix}_${uuid.slice(0, 12)}`;
}
