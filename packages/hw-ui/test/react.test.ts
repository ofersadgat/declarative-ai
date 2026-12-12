import * as React from "react";
import * as JsxRuntime from "react/jsx-runtime";
import { describe, expect, it } from "vitest";
import { CANVAS_RUN_EVENT, drawnBy, GET_UI_SUBMIT_VALUE, isUiScriptElement, RENDER_CANVAS, UI_HOST_PROPS, uiComponentNameOf, uiElementProps, type RenderCanvasProps, type UiAssign, type UiDrawingUpdate } from "../src/index.js";
import { transpileUiModule } from "../src/node.js";
import { asRequired, evaluateUiModule } from "../src/react.js";

describe("which UI function a call drew", () => {
  const names = new Set(["show_counter"]);

  it("is the function called, or the component asked for", () => {
    expect(drawnBy({ name: "show_counter" }, names)).toBe("show_counter");
    expect(drawnBy({ name: "step 3", fn: "show_counter" }, names)).toBe("show_counter");
    expect(drawnBy({ name: GET_UI_SUBMIT_VALUE, args: { component: "show_counter" } }, names)).toBe("show_counter");
    expect(drawnBy({ name: GET_UI_SUBMIT_VALUE, args: { component: { kind: "function", functionRef: "show_counter" } } }, names)).toBe("show_counter");
  });

  it("is nothing for a failed call, another function, or an unknown component", () => {
    expect(drawnBy({ name: "show_counter", ok: false }, names)).toBeUndefined();
    expect(drawnBy({ name: "fetch" }, names)).toBeUndefined();
    expect(drawnBy({ name: GET_UI_SUBMIT_VALUE, args: { component: "nope" } }, names)).toBeUndefined();
    expect(uiComponentNameOf(42)).toBeUndefined();
  });
});

describe("running a UI function's frozen code", () => {
  const modules = { react: asRequired(React), "react/jsx-runtime": asRequired(JsxRuntime) };

  it("hands back its components, built on the host's React", () => {
    const code = transpileUiModule("/w/Hello.tsx", `export function Hello({ who }: { who: string }) { return <b>hello {who}</b>; }`);
    const { Hello } = evaluateUiModule(code, modules) as { Hello: (props: { who: string }) => React.ReactElement };
    const element = Hello({ who: "there" });
    expect(React.isValidElement(element)).toBe(true);
    expect(element.type).toBe("b");
  });

  it("refuses an import the host does not provide, by name", () => {
    const code = transpileUiModule("/w/Bad.tsx", `import fs from "node:fs"; export const x = fs;`);
    expect(() => evaluateUiModule(code, modules)).toThrow(/cannot import 'node:fs'/);
  });
});

describe("asRequired", () => {
  // Like React Native's exports: getters, one of which throws where its native half is missing.
  const namespace = Object.defineProperties({}, {
    View: { enumerable: true, get: () => "View" },
    PushNotificationIOS: { enumerable: true, get: () => { throw new Error("no native module"); } },
  });

  it("reads a name only when it is used", () => {
    const required = asRequired(namespace);
    expect(required.View).toBe("View");
    expect(() => required.PushNotificationIOS).toThrow("no native module");
    expect(Object.keys(required)).toEqual(["View", "PushNotificationIOS", "default", "__esModule"]);
  });

  it("is the namespace itself as default, and says it is an ES module", () => {
    const required = asRequired(namespace);
    expect(required.default).toBe(namespace);
    expect(required.__esModule).toBe(true);
  });

  it("lets a UI function import from a namespace with a name it never reads", () => {
    const code = transpileUiModule("/w/Uses.tsx", `import { View } from "react-native"; export const v = View;`);
    expect(evaluateUiModule(code, { "react-native": asRequired(namespace) })).toMatchObject({ v: "View" });
  });
});

describe("the contract of a drawing bound to variables (SPEC §8.3, §8.4)", () => {
  it("names render_canvas and the canvas run event as hw does", async () => {
    const hw = await import("@declarative-ai/hw");
    expect(RENDER_CANVAS).toBe(hw.RENDER_CANVAS);
    expect(CANVAS_RUN_EVENT).toBe(hw.CANVAS_RUN_EVENT);
  });

  it("lists every prop the host passes beside the arguments", () => {
    expect([...UI_HOST_PROPS]).toEqual(["onSubmit", "submitted", "assign", "readOnly"]);
  });

  it("types render_canvas's props as the document and the host's assign", async () => {
    const writes: Array<[string, unknown]> = [];
    const assign: UiAssign = async (prop, value) => {
      writes.push([prop, value]);
      return { key: "canvas#/", version: 1 };
    };
    const props: RenderCanvasProps = { canvas: { nodes: [] }, assign };
    expect(await props.assign!("canvas", { nodes: [{ id: "a" }] })).toEqual({ key: "canvas#/", version: 1 });
    expect(writes).toEqual([["canvas", { nodes: [{ id: "a" }] }]]);
    const update: UiDrawingUpdate = { drawingId: "d1", component: RENDER_CANVAS, props: { canvas: {} }, vars: ["canvas"], live: false };
    expect(update.live).toBe(false);
  });
});

describe("an element a .tsx script drew (SCRIPTS.md §19)", () => {
  const element = { $element: "Notes", props: { title: "T", notes: { $var: "notes", value: "draft" }, onSave: { $handler: "onsave", bound: { item: "a" } } } };

  it("hands its component a variable as its value, and assign() writes the variable", async () => {
    expect(isUiScriptElement(element)).toBe(true);
    expect(isUiScriptElement({ props: {} })).toBe(false);
    const writes: Array<[string, unknown]> = [];
    const props = uiElementProps(element, { assignVar: async (name, value) => (writes.push([name, value]), { key: name, version: 1 }) });
    expect(props["title"]).toBe("T");
    expect(props["notes"]).toBe("draft");
    expect(await (props["assign"] as UiAssign)("notes", "edited")).toEqual({ key: "notes", version: 1 });
    expect(await (props["assign"] as UiAssign)("title", "x")).toMatchObject({ error: expect.stringMatching(/not a variable/) });
    expect(writes).toEqual([["notes", "edited"]]);
  });

  it("hands it a handler as a function that asks the engine, with what the element bound", () => {
    const calls: unknown[] = [];
    const props = uiElementProps(element, { handle: (handler, args, bound) => calls.push({ handler, args, bound }) });
    (props["onSave"] as (text: string) => void)("hello");
    expect(calls).toEqual([{ handler: "onsave", args: ["hello"], bound: { item: "a" } }]);
    expect("assign" in props).toBe(false);
  });
});
