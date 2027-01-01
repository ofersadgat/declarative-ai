/**
 * Claude's models, by the short names people type: `opus`, `opus-5.5`, `claude-opus-5-5`. Each route takes
 * them in its own spelling: the claude command its own short names, the Anthropic API full ids only,
 * OpenRouter a maker and a dot.
 *
 * The versions are the catalog's, written out here because the catalog is too large for a window to load;
 * `claude.test.ts` fails when the two differ.
 */

/** Each family's versions, newest first. */
export const CLAUDE_VERSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  fable: ["5-2", "5-1", "5"],
  haiku: ["5-5", "4-5", "3-5"],
  mythos: ["5-2", "5-1", "5"],
  opus: ["5-6", "5-5", "5", "4-8", "4-7", "4-6", "4-5", "4-1", "4", "4-0"],
  sonnet: ["5-6", "5-5", "5", "4-8", "4-6", "4-5", "4-2", "4", "4-0"],
});

/** The routes that take a Claude model by its short name. */
export const CLAUDE_ROUTES: readonly string[] = Object.freeze(["claude-cli", "anthropic", "openrouter"]);

const NAME = new RegExp(`^(?:claude-)?(${Object.keys(CLAUDE_VERSIONS).join("|")})(?:[-.]?(\\d+)(?:[-.](\\d+))?)?((?:-\\d{8})?(?:\\[[^\\]]*\\])?)$`, "i");

function claudeName(name: string): { family: string; version?: string; rest: string } | undefined {
  const found = NAME.exec(name);
  if (found === null) return undefined;
  const version = found[2] === undefined ? undefined : found[3] === undefined ? found[2] : `${found[2]}-${found[3]}`;
  return { family: found[1]!.toLowerCase(), ...(version !== undefined ? { version } : {}), rest: found[4] ?? "" };
}

/** Whether this is a Claude model by a short name or its own. */
export const isClaudeName = (name: string): boolean => claudeName(name) !== undefined;

/** A Claude model as a route takes it; a name with no version is the newest. Any other name is left as it is. */
export function claudeModelFor(route: string, name: string): string {
  const typed = claudeName(name);
  const own = name.toLowerCase() === "default";
  if (route === "claude-cli") {
    if (own) return "default";
    if (typed === undefined) return name;
    return typed.version === undefined ? `${typed.family}${typed.rest}` : `claude-${typed.family}-${typed.version}${typed.rest}`;
  }
  if ((typed === undefined && !own) || !CLAUDE_ROUTES.includes(route)) return name;
  const family = typed?.family ?? "sonnet";
  const version = typed?.version ?? CLAUDE_VERSIONS[family]![0]!;
  return route === "anthropic" ? `claude-${family}-${version}${typed?.rest ?? ""}` : `anthropic/claude-${family}-${version.replace("-", ".")}`;
}

/** Every short name, and the model it means through `route`: what `Names.shorts` holds. */
export function claudeShorts(route: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [family, versions] of Object.entries(CLAUDE_VERSIONS)) {
    for (const short of [family, ...versions.flatMap((version) => [`${family}-${version}`, `${family}-${version.replace("-", ".")}`])]) out[short] = `${route}/${claudeModelFor(route, short)}`;
  }
  return out;
}
