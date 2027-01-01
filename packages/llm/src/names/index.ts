/**
 * One name for whatever answers (`@declarative-ai/llm/names`): aliases, families and stacks of them, from
 * JaiRA's decision 0041. Pure and browser-safe. What applies them to a call is `withNames` in
 * `@declarative-ai/promptop`.
 *
 *  - an ALIAS is a start (a name, any model of a type, a workflow) and what is set over it;
 *  - a FAMILY is a type and lines, "when x, then y", the last with no `when`;
 *  - `a/b` lays `b` over `a`, and may be written wherever one name may.
 */
export * from "./types.js";
export * from "./claude.js";
export * from "./split.js";
export * from "./parse.js";
export * from "./resolve.js";
export * from "./stack.js";
export * from "./mentions.js";
export * from "./moved.js";
export * from "./trial.js";
export * from "./signature.js";
export * from "./workflow.js";
export * from "./fromPresets.js";
export * from "./speech.js";
export * from "./pictures.js";
