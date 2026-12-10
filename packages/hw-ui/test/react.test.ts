import * as React from "react";
import * as JsxRuntime from "react/jsx-runtime";
import { describe, expect, it } from "vitest";
import { drawnBy, GET_UI_SUBMIT_VALUE, uiComponentNameOf } from "../src/index.js";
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
