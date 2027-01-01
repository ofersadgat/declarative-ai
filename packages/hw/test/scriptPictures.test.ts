/** A picture asked for, and given, by a script: the same whether its calls are states of their own or its code's. */
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine } from "../src/engine.js";
import type { StateDef } from "../src/format.js";
import { loadBundle } from "../src/loader.js";
import { compileScript } from "../src/scriptCompile.js";
import { validateBundle } from "../src/validate.js";
import { FakePromptExecutor, newRegistry, ok } from "./fakes.js";

const ref = (name: string) => ({ artifact: true, name, format: "image/png", path: `/kept/${name}`, hash: name });

describe.each(["state", "calls"])("a script's pictures, compiled as %s", (mode) => {
  it("come as references, and go with the calls they are given to", async () => {
    const source = `import { llm } from "@declarative-ai/hw/script";
export const meta = { name: "s", compile: "${mode}" };
export default async function s(n: number): Promise<any> {
  const fox = await llm("a red fox", { output: { kind: "picture" }, aspectRatio: "16:9" });
  const night = await llm("make it night", { output: { kind: "picture" }, pictures: [fox] });
  const words = await llm("Describe this.", { pictures: [night] });
  return { all: [fox, night], name: night.name, words };
}`;
    const vfs = { read: (p: string) => (p === "/wf/s.ts" ? source : undefined), list: () => [] };
    const compiled = await compileScript({ file: "/wf/s.ts", stateId: "s", vfs, requirePath: ["/wf"] });
    const bundle = loadBundle(compiled.documents as Record<string, StateDef>, "s");
    expect(validateBundle(bundle, {} as never).errors).toEqual([]);
    let made = 0;
    const fake = new FakePromptExecutor(({ op }) => ok((op.output.kind === "blob" ? ref(`${++made}.png`) : "a fox at night") as never));
    const out = await new WorkflowEngine({ bundle, registry: newRegistry(), prompt: fake, validator: new SchemaValidator(), scripts: { vfs, requirePath: ["/wf"] } } as never).run({ inputs: { n: 1 } });
    expect(out.outcome).toBe("success");
    expect(JSON.stringify(out.outputs)).toContain(JSON.stringify({ all: [ref("1.png"), ref("2.png")], name: "2.png", words: "a fox at night" }).slice(1, -1));
    const given = fake.calls.map(({ op }) => (op.input as Record<string, { binding?: { json?: unknown } }>)["pictures"]?.binding?.json);
    expect(given).toEqual([undefined, [ref("1.png")], [ref("2.png")]]);
    expect(fake.calls[0]!.op).toMatchObject({ output: { kind: "blob", schema: { contentMediaType: "image/*" } }, config: { aspectRatio: "16:9" } });
  });
});
