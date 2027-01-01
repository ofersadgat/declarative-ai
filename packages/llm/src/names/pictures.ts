/** Pictures by name: what the catalog says a model does, as the types names are told apart by. */
import type { Modalities, PictureAbility } from "../model-catalog.js";
import type { CallType } from "./types.js";

/** What a catalog row says of a model, as far as pictures go. */
export interface SeenModel {
  modalities?: Modalities;
  pictures?: PictureAbility;
}

/** Everything a model does, what it is for first: one that makes pictures and writes is for pictures. Nothing when its row does not say. */
export function typesOf({ modalities, pictures }: SeenModel): CallType[] {
  const writes = modalities?.output?.includes("text") === true;
  return [
    ...(pictures !== undefined && (pictures.from?.min ?? 0) === 0 ? (["image"] as const) : []),
    ...(pictures?.from !== undefined ? (["image_edit"] as const) : []),
    ...(writes ? (["text"] as const) : []),
  ];
}

/** What a model is where `wanted` is asked for: that, when it does it, else what it is for. */
export function typeFor(row: SeenModel | undefined, wanted?: CallType): CallType | undefined {
  if (row === undefined) return undefined;
  const types = typesOf(row);
  return wanted !== undefined && types.includes(wanted) ? wanted : types[0];
}

/** Whether a model can be given a picture to look at; nothing when its row does not say. */
export const seesPictures = (row: SeenModel | undefined): boolean | undefined => row?.modalities?.input?.includes("image");
