/** The pictures of a prompt op: whether it asks for one, and those it is given. */
import type { ExecServices, InlineFamily, JsonValue, Parameter, PromptOp, ResolvedValue } from "@declarative-ai/exec";
import { mediaTypeOf, type FileInput, type FileKeeper, type KeptFile } from "@declarative-ai/llm";
import { itemsOf, mediumOf, type CallType } from "@declarative-ai/llm/names";

declare module "@declarative-ai/exec" {
  interface ExecServices {
    /** Where a file a model made is put. Without it, a made file is its bytes wherever it goes. */
    files?: FileKeeper;
  }
}

type Schema = Record<string, unknown>;
const isObject = (value: unknown): value is Record<string, JsonValue> => value !== null && typeof value === "object" && !Array.isArray(value);

/** A kept file as a value: the form `hw` knows as an `ArtifactRef`. */
export const referenceTo = (file: KeptFile): ResolvedValue => ({ artifact: true, name: file.name, format: file.mediaType, path: file.path, hash: file.hash });

/** The kept file a reference stands for. Its size is not in one. */
export const keptOf = (picture: { path: string; format?: string; name?: string; hash?: string }): KeptFile => ({
  name: picture.name ?? picture.path.split(/[\\/]/).pop()!,
  mediaType: picture.format ?? "image/png",
  path: picture.path,
  hash: picture.hash ?? "",
  size: 0,
});

/** A value that is a picture: bytes in a picture's place, or a reference to one. */
export const isPicture = (value: unknown): value is Uint8Array | { path: string; format?: string; name?: string; hash?: string } =>
  value instanceof Uint8Array || (isObject(value) && value["artifact"] === true && typeof value["path"] === "string" && (value["format"] === undefined || String(value["format"]).startsWith("image")));

const valueOf = (parameter: Parameter<InlineFamily>): unknown => {
  const { binding } = parameter as { binding?: unknown };
  return !isObject(binding) ? undefined : "json" in binding ? binding["json"] : (binding as { blob?: unknown })["blob"];
};

/** The pictures an op is given, in the order of its inputs. */
export function picturesOf(op: PromptOp<InlineFamily>): unknown[] {
  return Object.values(op.input ?? {}).flatMap((parameter) => {
    const schema = (parameter as { schema?: Schema }).schema;
    const media = (itemsOf(schema) ?? schema)?.["contentMediaType"];
    if (typeof media !== "string" || !media.startsWith("image")) return [];
    return [valueOf(parameter)].flat().filter(isPicture);
  });
}

/** An op given `pictures` besides what it has. */
export function withPictures(op: PromptOp<InlineFamily>, pictures: readonly unknown[]): PromptOp<InlineFamily> {
  if (pictures.length === 0) return op;
  const given: Parameter<InlineFamily> = { kind: "json", schema: { type: "array", items: { type: "string", contentMediaType: "image/*" } }, binding: { json: [...pictures] as JsonValue } };
  return { ...op, input: { ...op.input, pictures: given } };
}

/** What an op asks for, as the types names are told apart by. */
export function typeAsked(op: PromptOp<InlineFamily>): CallType {
  const schema = op.output.schema as Schema | undefined;
  if (op.output.kind === "blob" && mediumOf(schema) === "image") return picturesOf(op).length > 0 ? "image_edit" : "image";
  return op.output.kind === "json" && mediumOf(itemsOf(schema)) === "image" ? "image[]" : "text";
}

/** `op`, answered with a picture whatever it asked for. */
export const askingPicture = (op: PromptOp<InlineFamily>): PromptOp<InlineFamily> => ({ ...op, output: { ...op.output, kind: "blob", schema: { type: "string", contentMediaType: "image/*" } } });

/** A picture as a call sends it. Throws when it can't be read. */
export async function fileOf(picture: unknown, ctx: ExecServices): Promise<FileInput> {
  if (picture instanceof Uint8Array) return { mediaType: mediaTypeOf(picture) ?? "image/png", data: picture };
  const { path, format, name } = picture as { path: string; format?: string; name?: string };
  if (ctx.files === undefined) throw new Error(`${name ?? path} can't be read: nothing here keeps files`);
  const bytes = await ctx.files.read(path);
  return { mediaType: mediaTypeOf(bytes) ?? format ?? "image/png", ...(name !== undefined ? { filename: name } : {}), data: bytes };
}
