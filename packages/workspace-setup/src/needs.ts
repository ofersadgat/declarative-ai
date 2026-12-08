/**
 * What running a setup would take on a machine, step by step, said before anything runs — the shape a
 * host shows a person deciding whether to go ahead (`needsOf` in `./run` fills it in).
 */

/**
 * What one setup step would take on a machine. `there`: nothing to do · `installs`: a tool is installed
 * first · `password`: an install needs one, typed on that machine · `runs`: a command runs · `brings`:
 * files git ignores are copied from a machine · `writes`: a file or a folder is written — a repository
 * put at a ref, or a file the step says (its `detail` says which) · `cannot`: it cannot be done there.
 */
export interface SetupStepNeed {
  label: string;
  status: "there" | "installs" | "password" | "runs" | "brings" | "writes" | "cannot";
  detail?: string;
  /** Where it came from: `.nvmrc`, `.github/workflows/ci.yml · Install deps`. */
  source?: string;
}

/** How a machine stands for a whole setup: the worst of its steps. */
export type SetupReadiness = "ready" | "installs" | "password" | "cannot";

export function readinessOf(needs: readonly SetupStepNeed[]): SetupReadiness {
  if (needs.some((n) => n.status === "cannot")) return "cannot";
  if (needs.some((n) => n.status === "password")) return "password";
  if (needs.some((n) => n.status === "installs")) return "installs";
  return "ready";
}
