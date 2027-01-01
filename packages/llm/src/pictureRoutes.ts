/** The routes a picture can be asked through: what `ModelRouter.picturesFrom` has a source for. */
export const PICTURE_ROUTES = ["openrouter", "openai", "local"] as const;
export const makesPictures = (route: string | undefined): boolean => (PICTURE_ROUTES as readonly (string | undefined)[]).includes(route);
