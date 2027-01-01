/** Pictures of a script's `llm()`: asked for with `output: { kind: "picture" }`, and given in `pictures` (SCRIPTS.md §9). */
import type { JsonSchema } from "@declarative-ai/exec";

const PICTURE: JsonSchema = { type: "string", contentMediaType: "image/*" };

/** What a script holds for a picture: an `ArtifactRef` to where it is kept. */
export const PICTURE_VALUE: JsonSchema = {
  type: "object",
  properties: { artifact: { type: "boolean" }, name: { type: "string" }, format: { type: "string" }, path: { type: "string" }, hash: { type: "string" } },
  required: ["artifact", "name"],
};

/** The pictures a call is given. Its items say no `type`: each is a reference, or bytes. */
export const PICTURES_GIVEN: JsonSchema = { type: "array", items: { contentMediaType: "image/*" } };

/** The picture a call's `output` asks for; nothing when it asks for something else. */
export function pictureAsked(output: { schema?: unknown; kind?: unknown } | undefined): JsonSchema | undefined {
  const schema = output?.schema as { type?: unknown; contentMediaType?: unknown } | undefined;
  if (output?.kind === "picture") return (schema as JsonSchema | undefined) ?? PICTURE;
  return schema?.type === "string" && typeof schema.contentMediaType === "string" && schema.contentMediaType.startsWith("image/") ? (schema as JsonSchema) : undefined;
}
