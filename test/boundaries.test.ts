import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Dependencies point down: apps (JaiRA, topodiff, Inklings) use mist-weaver-framework and
 * declarative-ai, the framework uses declarative-ai, and declarative-ai uses neither. The framework's
 * repo-tools hold the same rules for the repositories above; this one can't import them, so it keeps
 * its own few lines.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const above = ["@mist-weaver-framework/", "@jaira/", "@topodiff/", "@inklings/"];
const skipped = new Set(["node_modules", "dist", "build", "coverage"]);

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    if (name.startsWith(".") || skipped.has(name)) return [];
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.[cm]?[jt]sx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

function imports(text: string): string[] {
  const patterns = [/^\s*(?:import|export)\b[^"';]*?\bfrom\s*["']([^"']+)["']/gm, /^\s*import\s*["']([^"']+)["']/gm, /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1] as string));
}

const show = (path: string): string => relative(root, path).split("\\").join("/");

describe("dependencies point down", () => {
  it("no package imports the framework or an app, or reaches outside the repository", () => {
    const offences = ["packages", "test"].flatMap((folder) =>
      sources(join(root, folder)).flatMap((path) =>
        imports(readFileSync(path, "utf8")).flatMap((specifier) => {
          if (specifier.startsWith(".")) {
            const fromRoot = relative(root, resolve(dirname(path), specifier));
            return fromRoot.startsWith("..") || isAbsolute(fromRoot) ? [`${show(path)} reaches outside the repository: ${specifier}`] : [];
          }
          return above.some((scope) => specifier.startsWith(scope)) ? [`${show(path)} imports ${specifier}`] : [];
        }),
      ),
    );
    expect(offences).toEqual([]);
  });

  it("no package depends on the framework or an app", () => {
    const manifests = ["package.json", ...readdirSync(join(root, "packages")).map((name) => `packages/${name}/package.json`)];
    const offences = manifests.flatMap((manifest) => {
      const json = JSON.parse(readFileSync(join(root, manifest), "utf8"));
      return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((section) =>
        Object.keys(json[section] ?? {})
          .filter((name) => above.some((scope) => name.startsWith(scope)))
          .map((name) => `${manifest} depends on ${name} (${section})`),
      );
    });
    expect(offences).toEqual([]);
  });
});
