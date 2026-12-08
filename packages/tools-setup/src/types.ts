/**
 * The words an install is said in, to whoever shows it: the ways a tool is installed, the commands
 * and steps an install runs as a person is shown them, the install menu, and what an install came to.
 */

/**
 * Every way a tool is installed. A program's own: its native installer, Homebrew, npm, Bun, pnpm,
 * WinGet, Chocolatey, Scoop, Apple's Command Line Tools (how a Mac gets git). The Linux system package
 * managers (`apt`, `dnf`, which run as root through sudo). And the version managers a machine may
 * already keep a language with: nvm, fnm, Volta, mise and asdf for Node; pyenv, uv, mise and asdf for
 * Python; rbenv for Ruby; rustup for Rust; Corepack for pnpm and yarn. Each updates differently —
 * `claude update` is wrong for a Homebrew cask, `npm i -g` is wrong for the native build — so the way
 * is read off where the binary lives rather than guessed.
 */
export type InstallMethod =
  | "native"
  | "homebrew"
  | "npm"
  | "bun"
  | "pnpm"
  | "winget"
  | "chocolatey"
  | "scoop"
  | "command-line-tools"
  | "apt"
  | "dnf"
  | "nvm"
  | "fnm"
  | "volta"
  | "mise"
  | "asdf"
  | "pyenv"
  | "uv"
  | "rbenv"
  | "rustup"
  | "corepack";

/** A command an install runs, as its output names it: what it runs, and — of several steps — which step it is. */
export interface InstallCommandShown {
  display: string;
  /** `Step 2 of 3: Node.js (fnm)`. */
  step?: string;
}

/**
 * One command of an install that takes more than one, as shown before it runs: what it installs, the
 * way, and the command as a person would type it. `elevated` asks for an administrator's password in
 * the system's own window (macOS's, polkit's on Linux, Windows' UAC) — the installer never sees it.
 */
export interface InstallStepShown {
  /** What this step installs: "fnm", "Node.js", "Homebrew", "Gemini CLI". */
  title: string;
  via: string;
  display: string;
  elevated?: boolean;
}

/**
 * One row of an install menu. A row is one step: it runs its `steps` (one command — or a few, where
 * what it installs needs its own installer first: "fnm — installs fnm, then Node.js") and then the
 * first of `next`, whose others are the other ways to take the step after. A row with no steps only
 * groups the ways to get something the install needs ("Node.js"). Pressed, a row runs to the end by
 * the first of each `next`; chosen through its arrows, by the path chosen.
 */
export interface InstallChoice {
  /** Unique among its siblings; a path of keys from the top names one way through. */
  key: string;
  /** What the row says: "Node.js", "fnm", "npm", "Homebrew". */
  name: string;
  steps: InstallStepShown[];
  /** The ways to take the step after this one, the recommended first; absent at the last step. */
  next?: InstallChoice[];
}

/**
 * What an install or update came to. `path` is where the binary is now, and `onPath` whether the bare
 * command reaches it from this process — false is an install that worked and a command that still will not.
 */
export type InstallOutcome = { ok: true; path?: string; onPath?: boolean } | { ok: false; reason: string };
