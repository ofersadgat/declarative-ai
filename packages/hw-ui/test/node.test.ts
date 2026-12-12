import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkflowBundle } from "@declarative-ai/hw";
import { instantiate } from "@declarative-ai/hw";
import type { JsonSchema } from "@declarative-ai/exec";
import { canonicalModulePath } from "@declarative-ai/hw";
import { freezeUiFunctions, GET_UI_SUBMIT_VALUE, GET_UI_SUBMIT_VALUE_SIGNATURE, transpileUiModule, uiFunctionIndex, uiFunctionSignature, withUiSignatures } from "../src/node.js";

const COUNTER = `import { useState } from "react";
import { Pressable, Text, View } from "react-native";

/** A counter that can be asked for its count. */
export function show_counter(props: {
  start: number;
  label?: string;
  step?: 1 | 2 | 5;
  onSubmit?: (count: number) => void;
  submitted?: number;
}) {
  const [count, setCount] = useState(props.start);
  const done = "submitted" in props;
  return (
    <View>
      <Text>{props.label ?? "Count"}: {done ? props.submitted : count}</Text>
      {!done && <Pressable onPress={() => setCount(count + (props.step ?? 1))}><Text>+</Text></Pressable>}
      {!done && props.onSubmit && <Pressable onPress={() => props.onSubmit!(count)}><Text>Done</Text></Pressable>}
    </View>
  );
}

export default function Banner({ text, tags }: { text: string; tags: string[] }) {
  return <Text>{text} {tags.join(", ")}</Text>;
}
`;

let dir: string;
let functions: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hw-ui-"));
  functions = join(dir, "functions");
  mkdirSync(functions, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const bundleCalling = (...ops: unknown[]): WorkflowBundle =>
  ({ rootId: "root", states: Object.fromEntries(ops.map((operation, i) => [`s${i}`, { id: `s${i}`, operation }])) }) as unknown as WorkflowBundle;

describe("uiFunctionIndex", () => {
  it("reads each exported component, a default export under its file's name", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const index = uiFunctionIndex([functions]);
    expect([...index.byName.keys()].sort()).toEqual(["Counter", "show_counter"]);
    expect(index.byName.get("Counter")!.fn.exportName).toBe("default");
  });

  it("types the props a workflow fills, without onSubmit or submitted, and the answer from onSubmit", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const { fn } = uiFunctionIndex([functions]).byName.get("show_counter")!;
    expect(fn.props).toEqual({
      type: "object",
      properties: { start: { type: "number" }, label: { type: "string" }, step: { enum: [1, 2, 5] } },
      required: ["start"],
    });
    expect(fn.answer).toEqual({ type: "number" });
  });

  it("knows a component with no onSubmit cannot be asked", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const { fn } = uiFunctionIndex([functions]).byName.get("Counter")!;
    expect(fn.answer).toBeUndefined();
    expect(fn.props).toEqual({ type: "object", properties: { text: { type: "string" }, tags: { type: "array", items: { type: "string" } } }, required: ["text", "tags"] });
  });

  it("lets the nearest folder on the search path answer a name", () => {
    const near = join(dir, "near");
    mkdirSync(near);
    writeFileSync(join(near, "A.tsx"), `export function show_counter(props: { n: number }) { return null; }`);
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    expect(uiFunctionIndex([near, functions]).byName.get("show_counter")!.fn.file).toBe(canonicalModulePath(join(near, "A.tsx")));
  });

  it("marks a file that imports what the window does not provide", () => {
    writeFileSync(join(functions, "Bad.tsx"), `import fs from "node:fs";\nimport type { ReactNode } from "whatever";\nexport function bad() { return null; }`);
    const module = uiFunctionIndex([functions]).modules[0]!;
    expect(module.problem).toContain("node:fs");
    expect(module.problem).not.toContain("whatever");
  });
});

describe("transpileUiModule", () => {
  it("emits CommonJS through React's automatic runtime", () => {
    const code = transpileUiModule("Counter.tsx", COUNTER);
    expect(code).toContain('require("react/jsx-runtime")');
    expect(code).toContain('require("react-native")');
    expect(code).toContain("exports.show_counter");
  });
});

describe("freezeUiFunctions", () => {
  it("asks about the file of every component a bundle names, saying it runs in the window", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const bundle = bundleCalling({ kind: "function", functionRef: "get_ui_submit_value", input: { component: { binding: { text: "show_counter" } } } });
    const ui = freezeUiFunctions([functions], () => undefined, bundle);
    expect(ui.pending).toHaveLength(1);
    expect(ui.pending[0]).toMatchObject({ runsIn: "window", symbols: ["show_counter"] });
    expect(ui.frozen.size).toBe(0);
  });

  it("freezes an approved component with its types and code, and digests it", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const hash = uiFunctionIndex([functions]).modules[0]!.hash;
    const ui = freezeUiFunctions([functions], () => hash, bundleCalling({ kind: "function", functionRef: "show_counter" }));
    expect(ui.pending).toEqual([]);
    expect(ui.frozen.get("show_counter")!.frozen.answer).toEqual({ type: "number" });
    expect(ui.frozen.get("show_counter")!.code).toContain("exports.show_counter");
    expect(ui.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("asks again after the file changed, naming the hash approved before", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const ui = freezeUiFunctions([functions], () => "an-older-hash", bundleCalling({ kind: "function", functionRef: "show_counter" }));
    expect(ui.pending[0]!.previousHash).toBe("an-older-hash");
  });

  it("finds a name a script calls, and ignores components nothing names", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const script = { kind: "function", functionRef: "$script", input: { code: { binding: { text: 'await $rt.call("show_counter", {start: 1})' } } } };
    const ui = freezeUiFunctions([functions], () => undefined, bundleCalling(script));
    expect(ui.pending[0]!.symbols).toEqual(["show_counter"]);
  });

  it("refuses a component whose file imports what the window does not provide", () => {
    writeFileSync(join(functions, "Bad.tsx"), `import fs from "node:fs";\nexport function bad() { return null; }`);
    const ui = freezeUiFunctions([functions], () => undefined, bundleCalling({ kind: "function", functionRef: "bad" }));
    expect(ui.problems[0]).toContain("node:fs");
  });
});

describe("freezeUiFunctions, for a .tsx script (SCRIPTS.md §19)", () => {
  const FROM = canonicalModulePath("/w/s.tsx");
  const UI = { source: `import { Text } from "react-native";\nexport function Notes({ notes }: { notes: string }) { return <Text>{notes}</Text>; }\n`, components: { Notes: { props: { type: "object", properties: { notes: { type: "string" } }, required: ["notes"] } } } };
  const scriptBundle = (ui: unknown = UI): WorkflowBundle =>
    ({ rootId: "s", states: { s: { id: "s", operation: { kind: "function", functionRef: "$script" }, generated: { from: FROM, inputs: { [FROM]: "h1" }, ui } } } }) as unknown as WorkflowBundle;

  it("asks about the script for its components, as code that runs in the window", () => {
    const ui = freezeUiFunctions([], () => undefined, scriptBundle());
    expect(ui.pending).toEqual([{ file: FROM, hash: "h1", source: UI.source, runsIn: "window", symbols: ["Notes"] }]);
    expect(ui.frozen.size).toBe(0);
  });

  it("freezes them once the script is approved at the hash its compile recorded", () => {
    const ui = freezeUiFunctions([functions], (file) => (file === FROM ? "h1" : undefined), scriptBundle());
    expect(ui.pending).toEqual([]);
    expect(ui.frozen.get("Notes")!.frozen).toEqual({ file: FROM, exportName: "Notes", hash: "h1", props: UI.components.Notes.props });
    expect(ui.frozen.get("Notes")!.code).toContain("exports.Notes");
    expect(ui.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a component named as another UI function, and one importing what the window lacks", () => {
    writeFileSync(join(functions, "N.tsx"), `export function Notes(props: { n: number }) { return null; }`);
    expect(freezeUiFunctions([functions], () => "h1", scriptBundle()).problems[0]).toContain(`'Notes', a component of ${FROM}, has the name of another UI function`);
    const bad = { ...UI, source: `import fs from "node:fs";\n` + UI.source };
    expect(freezeUiFunctions([], () => "h1", scriptBundle(bad)).problems[0]).toContain("node:fs");
  });
});

describe("signatures (typed calls)", () => {
  it("calls a component by its props as named slots, with the host's onSubmit and submitted beside them", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const signature = uiFunctionSignature(uiFunctionIndex([functions]).byName.get("show_counter")!.fn);
    expect(Object.keys(signature.input)).toEqual(["start", "label", "step", "onSubmit", "submitted"]);
    expect(signature.input.start).toEqual({ kind: "json", schema: { type: "number" } });
    expect(signature.input.label?.optional).toBe(true);
    // onSubmit's parameter is `value` whatever the component called it: it is matched by name.
    expect(signature.input.onSubmit).toMatchObject({ kind: "function", optional: true, schema: { input: { value: { schema: { type: "number" } } } } });
    expect(signature.input.submitted).toEqual({ kind: "json", optional: true, schema: { type: "number" } });
  });

  it("makes get_ui_submit_value return what the component submits, and take the props it takes", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const signature = uiFunctionSignature(uiFunctionIndex([functions]).byName.get("show_counter")!.fn);
    const component = { kind: "function", input: signature.input, output: { schema: { type: "null" } } } as unknown as JsonSchema;
    const instance = instantiate(GET_UI_SUBMIT_VALUE_SIGNATURE, { component });
    expect(instance.output).toEqual({ type: "number" });
    expect(instance.input.props).toMatchObject({ properties: { start: { type: "number" } }, required: ["start"], additionalProperties: false });
  });

  it("adds the components and the helper to a load's callees, leaving the host's own first", () => {
    writeFileSync(join(functions, "Counter.tsx"), COUNTER);
    const hostOwn = { signature: { input: {}, output: { name: "output", kind: "json" } } } as const;
    const callees = withUiSignatures(new Map([["Counter", hostOwn]]), [functions]);
    expect(callees.get(GET_UI_SUBMIT_VALUE)?.signature).toBe(GET_UI_SUBMIT_VALUE_SIGNATURE);
    expect(callees.has("show_counter")).toBe(true);
    expect(callees.get("Counter")).toBe(hostOwn);
    expect(callees.has("nothing")).toBe(false);
  });
});

describe("variable props (SPEC §8.3)", () => {
  it("leaves the host's assign and readOnly out of the props a workflow fills", () => {
    writeFileSync(
      join(functions, "Board.tsx"),
      `export function render_canvas(props: { canvas: { nodes?: unknown[] }; assign?: (prop: string, value: unknown) => Promise<unknown>; readOnly?: boolean }) { return null; }`,
    );
    const { fn } = uiFunctionIndex([functions]).byName.get("render_canvas")!;
    expect(fn.props).toEqual({ type: "object", properties: { canvas: { type: "object", properties: { nodes: { type: "array", items: {} } } } }, required: ["canvas"] });
    expect(Object.keys(uiFunctionSignature(fn).input)).toEqual(["canvas"]);
  });
});
