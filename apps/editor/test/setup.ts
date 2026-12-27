// jsdom gaps the editor touches.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
const g = globalThis as unknown as Record<string, unknown>;
g['ResizeObserver'] ??= ResizeObserverStub;
g['structuredClone'] ??= <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
g['IS_REACT_ACT_ENVIRONMENT'] = true;
