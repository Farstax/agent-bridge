// One module load per renderer, shared across diagrams/messages. A rejected
// import is never cached here; browsers can still remember failed modules,
// hence the explicit Reload action instead of an automatic page refresh.
const imports = new Map<string, Promise<unknown>>();
const listeners = new Set<() => void>();
let updateNeeded = false;
export function deskUpdateNeeded() { return updateNeeded; }
export function subscribeDeskUpdate(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function reportRendererLoadFailure() {
  if (updateNeeded) return;
  updateNeeded = true;
  for (const listener of listeners) listener();
}
if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", reportRendererLoadFailure);
}

export function lazyRenderer<T>(key: string, importer: () => Promise<T>): Promise<T> {
  const existing = imports.get(key);
  if (existing) return existing as Promise<T>;
  const load = Promise.resolve().then(importer).catch(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    return importer();
  }).catch(error => {
    imports.delete(key);
    reportRendererLoadFailure();
    throw error;
  });
  imports.set(key, load);
  return load;
}

export function isChunkLoadError(error: unknown): boolean {
  return error instanceof Error && /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk|unable to preload css/i.test(error.message);
}

/** Mermaid has its own non-abortable execution queue. Don't feed it further
 * work or change global config once a job times out; let the user retry after
 * the actual job settles, or reload if it never does. */
export class DiagramRenderTimeout extends Error {}
export function createRenderQueue(timeoutMs = 10_000) {
  let queue: Promise<void> = Promise.resolve();
  let stalled = false;
  return function enqueue<T>(render: () => Promise<T>): Promise<T> {
    const pending = queue.then(async () => {
      if (stalled) throw new DiagramRenderTimeout("diagram renderer still busy");
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const work = Promise.resolve().then(render).finally(() => {
        if (timedOut) stalled = false;
      });
      try {
        return await Promise.race([
          work,
          new Promise<never>((_, reject) => { timer = setTimeout(() => {
            stalled = timedOut = true;
            reject(new DiagramRenderTimeout("diagram render timed out"));
          }, timeoutMs); }),
        ]);
      } finally { clearTimeout(timer); }
    });
    queue = pending.then(() => {}, () => {});
    return pending;
  };
}
