/**
 * A GENERIC SIGNATURE (SPEC §7.5.8): a registered function whose result type depends on what it is passed.
 *
 * The case it exists for is a host's "draw this component and return what it submits":
 *
 *     get_ui_submit_value<T, R>(component: (T & { onSubmit: (value: R) => void, submitted?: R }) => void, props: T): R
 *
 * written as a signature whose slot schemas hold `$param` holes. Each test is one promise:
 *
 *  - the result is the type the component's `onSubmit` takes, in an expression and as a state's own call;
 *  - `props` is checked against the parameters the component declares beyond `onSubmit`/`submitted`;
 *  - what RUNS is the same operation as ever — the component arrives as an operation value;
 *  - a variable nothing binds is the universal schema, never a hole leaking into a checker.
 */
import { describe, expect, it } from "vitest";
import { hostFunction, type ExecServices, type FunctionInputs, type InlineFamily, type JsonSchema, type ResolvedValue, type Signature } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine } from "../src/engine.js";
import { loadBundle } from "../src/loader.js";
import { validateBundle } from "../src/validate.js";
import { concreteSchema, instantiate, isGenericSignature } from "../src/generic.js";
import { newRegistry } from "./fakes.js";
import type { StateDef } from "../src/format.js";
import type { WorkflowMetrics } from "../src/ports.js";

/** `show_counter({ count, onSubmit?, submitted? })` — a component whose answer is a number. */
const SHOW_COUNTER = {
  input: {
    count: { kind: "json", schema: { type: "number" } },
    onSubmit: { kind: "function", optional: true, schema: { input: { value: { kind: "json", schema: { type: "number" } } } } },
    submitted: { kind: "json", optional: true, schema: { type: "number" } },
  },
  output: { name: "output", kind: "json", schema: { type: "null" } },
} as unknown as Signature<InlineFamily>;

/** `pick_name({ names, onSubmit? })` — an answer that is a string. */
const PICK_NAME = {
  input: {
    names: { kind: "json", schema: { type: "array", items: { type: "string" } } },
    onSubmit: { kind: "function", optional: true, schema: { input: { value: { kind: "json", schema: { type: "string" } } } } },
  },
  output: { name: "output", kind: "json", schema: { type: "null" } },
} as unknown as Signature<InlineFamily>;

const GET_UI_SUBMIT_VALUE = {
  input: {
    component: {
      kind: "function",
      index: 0,
      schema: {
        input: {
          onSubmit: { kind: "function", schema: { input: { value: { kind: "json", schema: { $param: "R" } } } } },
          submitted: { kind: "json", optional: true, schema: { $param: "R" } },
        },
        $rest: { $param: "T" },
      },
    },
    props: { kind: "json", index: 1, schema: { $param: "T" } },
  },
  output: { name: "output", kind: "json", schema: { $param: "R" } },
} as unknown as Signature<InlineFamily>;

function registry(seen: { component?: unknown; props?: unknown } = {}) {
  const r = newRegistry();
  const caps = { interactive: false, readOnly: true, memoizable: false } as const;
  r.functions.set("show_counter", hostFunction<ExecServices, WorkflowMetrics>(async () => ({ value: null }), caps, { signature: SHOW_COUNTER }));
  r.functions.set("pick_name", hostFunction<ExecServices, WorkflowMetrics>(async () => ({ value: null }), caps, { signature: PICK_NAME }));
  r.functions.set(
    "get_ui_submit_value",
    hostFunction<ExecServices, WorkflowMetrics>(
      async (inputs: FunctionInputs) => {
        seen.component = inputs.component;
        seen.props = inputs.props;
        return { value: 7 as ResolvedValue };
      },
      caps,
      { signature: GET_UI_SUBMIT_VALUE },
    ),
  );
  return r;
}

function bundleOf(state: Record<string, unknown>) {
  return loadBundle({ s: state as unknown as StateDef }, "s", { functions: registry().functions });
}

const messagesOf = (state: Record<string, unknown>): string => {
  const report = validateBundle(bundleOf(state), { functions: registry().functions });
  return report.errors.map((e) => `${e.path}: ${e.message}`).join("\n");
};

/** A state whose own call is `get_ui_submit_value`, publishing what it returns as `n`. */
const stateForm = (call: string, schema: unknown = { type: "number" }) => ({
  operation: { kind: "function", function: call },
  outputs: { n: { schema, binding: ".operation.output" } },
});

/** A state publishing the call as an expression. */
const expressionForm = (expr: string, schema: unknown = { type: "number" }) => ({
  operation: { kind: "function", function: "show_counter", args: { count: 1 } },
  outputs: { n: { schema, binding: { $expr: expr } } },
});

describe("instantiation", () => {
  it("knows a signature with a type variable is generic, and one without is not", () => {
    expect(isGenericSignature(GET_UI_SUBMIT_VALUE)).toBe(true);
    expect(isGenericSignature(SHOW_COUNTER)).toBe(false);
  });

  it("binds R from onSubmit and T from the rest of the component's parameters", () => {
    const component = { kind: "function", input: SHOW_COUNTER.input, output: { schema: { type: "null" } } } as unknown as JsonSchema;
    const instance = instantiate(GET_UI_SUBMIT_VALUE, { component });
    expect(instance.output).toEqual({ type: "number" });
    expect(instance.input.props).toEqual({ type: "object", properties: { count: { type: "number" } }, required: ["count"], additionalProperties: false });
  });

  it("collapses a variable nothing binds to the universal schema", () => {
    expect(instantiate(GET_UI_SUBMIT_VALUE, {}).output).toEqual({});
    expect(concreteSchema(GET_UI_SUBMIT_VALUE.input.component!.schema)).not.toHaveProperty("$rest");
  });
});

describe("a generic call types from what it is passed", () => {
  it("types an expression call by the component's onSubmit", () => {
    expect(messagesOf(expressionForm("get_ui_submit_value(show_counter, {count: 3})"))).toBe("");
    expect(messagesOf(expressionForm("get_ui_submit_value(show_counter, {count: 3})", { type: "string" }))).toMatch(/number/);
    // Another component, another answer type.
    expect(messagesOf(expressionForm("get_ui_submit_value(pick_name, {names: ['a']})", { type: "string" }))).toBe("");
  });

  it("types a state's own call, so .operation.output is the answer", () => {
    expect(messagesOf(stateForm("get_ui_submit_value(show_counter, {count: 3})"))).toBe("");
    expect(messagesOf(stateForm("get_ui_submit_value(show_counter, {count: 3})", { type: "string" }))).toMatch(/number/);
    expect(messagesOf(stateForm("get_ui_submit_value(pick_name, {names: ['a', 'b']})", { type: "string" }))).toBe("");
  });

  it("checks props against what the component takes", () => {
    expect(messagesOf(stateForm("get_ui_submit_value(show_counter, {count: 'three'})"))).toMatch(/'get_ui_submit_value' is passed 'props'/);
    expect(messagesOf(stateForm("get_ui_submit_value(show_counter, {count: 3, colour: 'red'})"))).toMatch(/'get_ui_submit_value' is passed 'props'/);
    expect(messagesOf(stateForm("get_ui_submit_value(show_counter, {})"))).toMatch(/'get_ui_submit_value' is passed 'props'/);
    expect(messagesOf(expressionForm("get_ui_submit_value(show_counter, {count: 'three'})"))).toMatch(/'get_ui_submit_value' is passed 'props'/);
  });
});

describe("what runs is unchanged", () => {
  it("hands the function the component as an operation, and its answer comes back typed", async () => {
    const seen: { component?: unknown; props?: unknown } = {};
    const bundle = bundleOf(stateForm("get_ui_submit_value(show_counter, {count: 3})"));
    // The engine's slots carry no type variable: the call's operation is the concrete one.
    expect(JSON.stringify(bundle.states.s!.operation)).not.toContain("$param");
    const engine = new WorkflowEngine({ bundle, registry: registry(seen), validator: new SchemaValidator() });
    const result = await engine.run({ inputs: {} });
    expect(result.failure).toBeUndefined();
    expect(result.outputs?.n).toBe(7);
    expect(seen.component).toMatchObject({ kind: "function", functionRef: "show_counter" });
    expect(seen.props).toEqual({ count: 3 });
  });
});
