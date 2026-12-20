/**
 * The model routers an app has let go of, and what each one's `local` server serves.
 *
 * A `local` route with a `serve` block starts `llama-server` on the router's first call (its
 * `ManagedServer`), and only the router that started it stops it; a new router ADOPTS a server already
 * answering on the port. An app makes a new router whenever its settings are read again, so two things
 * go wrong unless someone keeps track:
 *
 *  - **Orphans.** The old router is dropped and its server outlives it (on Windows a child outlives its
 *    parent), holding gigabytes of memory until the machine restarts.
 *  - **The wrong model.** Switching the served model keeps the port, so the new router adopts the OLD
 *    server and answers every `local/…` call with the model the person just switched away from.
 *
 * So a router let go of while the settings still serve the same model (a key was typed, a program
 * installed) is KEPT: the next router adopts its server, and a model that took minutes to load is not
 * loaded again for a setting that has nothing to do with it. It stops with the app. When the settings
 * serve another model, or none, it is stopped NOW, with every router kept for the same server.
 *
 * Inklings, JaiRA and topodiff each make and drop routers in their own way; this is the part they share.
 */
import type { ModelsConfig } from "./models-config.js";
import type { ModelRouter } from "./router.js";

/**
 * What the `local` route starts, as one string: two routers with the same key start the same
 * `llama-server` on the same port. Undefined when the route starts nothing (no `serve` block).
 */
export function servedKeyOf(models: ModelsConfig | undefined): string | undefined {
  const local = models?.routes?.["local"];
  return local?.serve === undefined || local.baseURL === undefined ? undefined : JSON.stringify({ baseURL: local.baseURL, serve: local.serve });
}

export class ServedRouters {
  private readonly kept = new Map<ModelRouter, string>();

  /**
   * A router let go of. `was` is what the `local` route started when the router was made (`servedKeyOf`
   * of the settings it was made from); `next`, what the settings start now. Resolves once whatever had
   * to stop has stopped, so a caller that awaits it knows the next router cannot adopt the old server.
   */
  letGo(router: ModelRouter, was: string | undefined, next: string | undefined): Promise<void> {
    if (was !== undefined && was === next) {
      this.kept.set(router, was);
      return Promise.resolve();
    }
    const stopping = [router, ...[...this.kept].filter(([, key]) => was !== undefined && key === was).map(([kept]) => kept)];
    for (const one of stopping) this.kept.delete(one);
    // Each `close` kills what it started before it awaits anything, so a quit that does not wait still stops it.
    return Promise.all(stopping.map((one) => one.close?.())).then(() => undefined);
  }

  /** Every router kept, and `current` (the ones still in use) with them, stopped: the app is closing. */
  stopAll(...current: ModelRouter[]): Promise<void> {
    const stopping = [...current, ...this.kept.keys()];
    this.kept.clear();
    return Promise.all(stopping.map((one) => one.close?.())).then(() => undefined);
  }

  /** How many are kept: for tests and diagnostics. */
  get size(): number {
    return this.kept.size;
  }
}
