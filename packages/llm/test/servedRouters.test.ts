import { describe, expect, it } from "vitest";
import type { ModelRouter } from "../src/router.js";
import { ServedRouters, servedKeyOf } from "../src/servedRouters.js";

const router = (): ModelRouter & { closed: number } => {
  const one = { closed: 0, resolveModel: () => undefined as never, isAnthropic: () => false, close: async () => void one.closed++ };
  return one;
};

const serving = (model: string) => ({ routes: { local: { baseURL: "http://127.0.0.1:5000/v1", serve: { command: "llama-server", args: ["-m", model] } } } });

describe("servedKeyOf", () => {
  it("names what the local route starts, and nothing when it starts nothing", () => {
    expect(servedKeyOf(serving("a.gguf"))).toBe(servedKeyOf(serving("a.gguf")));
    expect(servedKeyOf(serving("a.gguf"))).not.toBe(servedKeyOf(serving("b.gguf")));
    expect(servedKeyOf({ routes: { local: { baseURL: "http://localhost:11434/v1" } } })).toBeUndefined();
    expect(servedKeyOf(undefined)).toBeUndefined();
  });
});

describe("ServedRouters", () => {
  it("keeps a router whose model is still served, so the next one adopts its server", async () => {
    const routers = new ServedRouters();
    const one = router();
    const key = servedKeyOf(serving("a.gguf"));
    await routers.letGo(one, key, key);
    expect(one.closed).toBe(0);
    expect(routers.size).toBe(1);
  });

  it("stops a router, and every one kept for the same server, when the model changes", async () => {
    const routers = new ServedRouters();
    const [first, second] = [router(), router()];
    const a = servedKeyOf(serving("a.gguf"));
    await routers.letGo(first, a, a);
    await routers.letGo(second, a, servedKeyOf(serving("b.gguf")));
    expect([first.closed, second.closed]).toEqual([1, 1]);
    expect(routers.size).toBe(0);
  });

  it("stops one that served nothing at once, and the rest with the app", async () => {
    const routers = new ServedRouters();
    const [plain, kept, current] = [router(), router(), router()];
    await routers.letGo(plain, undefined, undefined);
    expect(plain.closed).toBe(1);
    const a = servedKeyOf(serving("a.gguf"));
    await routers.letGo(kept, a, a);
    await routers.stopAll(current);
    expect([kept.closed, current.closed]).toEqual([1, 1]);
  });
});
