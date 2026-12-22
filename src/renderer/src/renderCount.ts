/**
 * Development and e2e builds only (compiled out of production builds): how many times a component
 * rendered, for tests that check the editor is not re-rendered on every played frame.
 */
export function countRender(name: string): void {
  if (!(import.meta.env.DEV || import.meta.env.MODE === 'e2e')) return;
  const w = window as unknown as { __cutroomRenders?: Record<string, number> };
  const counts = (w.__cutroomRenders ??= {});
  counts[name] = (counts[name] ?? 0) + 1;
}
