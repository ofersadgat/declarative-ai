import { describe, expect, it } from "vitest";
import { nodeCommandRunner } from "../src/commands.js";

describe("nodeCommandRunner", () => {
  it("gives a program that exits without reading its input its own result, not a broken pipe", async () => {
    const result = await nodeCommandRunner.run(process.execPath, ["-e", "process.exit(3)"], { stdin: "x".repeat(8 * 1024 * 1024) });
    expect(result.code).toBe(3);
  });
});
