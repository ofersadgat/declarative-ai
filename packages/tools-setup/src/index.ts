/**
 * Installing tools the way the machine already installs them — through whatever put a tool there
 * before (Homebrew, npm, a version manager, WinGet, apt, ...), or the recommended way when nothing did.
 *
 *  - `catalog`: what each tool is called by each installer ({@link ToolPackage}).
 *  - `locate`: where its binary is and which installers are here — file checks, or one `sh` inside a
 *    guest (a WSL distro, a container).
 *  - `origin`: how it got there, read off where it lives.
 *  - `plan`: what installs, updates or brings it to a version from here.
 *  - `runPlan`: running one of those, its output streamed.
 *  - `version`: what it says it is, and whether that is what was asked.
 *  - `tool`: a request for a tool at a version — {@link checkTool} looks, {@link ensureTool} installs.
 *  - `chain`: an install menu, step by step, for a tool whose installer needs something first.
 *  - `shellEnv`: the PATH and variables the person's own terminal has.
 *
 * Programs run through a {@link CommandRunner} the host hands in, bound to where the tool is.
 */
export * from "./types.js";
export * from "./commands.js";
export * from "./catalog.js";
export * from "./locate.js";
export * from "./origin.js";
export * from "./plan.js";
export * from "./runPlan.js";
export * from "./version.js";
export * from "./tool.js";
export * from "./chain.js";
export * from "./shellEnv.js";
