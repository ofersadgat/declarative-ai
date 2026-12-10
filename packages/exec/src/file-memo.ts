/**
 * A memo on disk (`@declarative-ai/exec/file-memo`, Node only): a model's answer to the same input is
 * never paid for twice, across runs and restarts. From topodiff's review host.
 *
 * Two rules make a durable memo hit at all, and both are easy to miss because a miss is silent — it
 * just recomputes:
 *
 * - A FIXED namespace. `withMemoize`'s default is a token per process (safe for a cache that dies with
 *   the process), so a store that outlives it never matches; {@link withFileMemo} requires one.
 * - No session in the key. The engine opens a session per state with a new id every run, and the memo
 *   keys on it ({@link withoutSession}); {@link withFileMemo} drops it in front of the memo.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InlineFamily, Operation, ResolvedValue } from "@declarative-ai/ops";
import type { ExecMetrics, ExecResult, Executor, ExecutorWrapper, ExecServices } from "./contract.js";
import { withMemoize, type MemoCache, type MemoizeOptions } from "./memo.js";
import { withoutSession } from "./standalone.js";

/** A {@link MemoCache} of one JSON file per key in a folder, written whole (beside, then renamed). */
export class FileMemoCache implements MemoCache {
  constructor(private readonly directory: string) {
    mkdirSync(directory, { recursive: true });
  }

  private path(key: string): string {
    return join(this.directory, `${createHash("sha256").update(key).digest("hex")}.json`);
  }

  get(key: string): ExecResult<ResolvedValue> | undefined {
    const path = this.path(key);
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8")) as ExecResult<ResolvedValue>;
  }

  set(key: string, outcome: ExecResult<ResolvedValue>): void {
    const path = this.path(key);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(outcome));
    renameSync(temporary, path);
  }
}

export interface FileMemoOptions<Op = Operation<InlineFamily>> extends Omit<MemoizeOptions<Op>, "namespace"> {
  /** The folder answers are kept in. */
  directory: string;
  /**
   * Who answers: required, because the default is a token per process and this cache outlives the
   * process. Name what makes the answers differ that the op does not already say (a model in the op's
   * config already separates two models' answers).
   */
  namespace: string;
}

/**
 * The durable memo as one wrapper: `withMemoize` over a {@link FileMemoCache} with a fixed namespace,
 * and the session dropped in front of it, for a host whose every call stands alone.
 */
export function withFileMemo<R extends ExecServices = ExecServices, M extends ExecMetrics = ExecMetrics, Op = Operation<InlineFamily>, Out = ResolvedValue>(
  options: FileMemoOptions<Op>,
): ExecutorWrapper<R, R, M, Op, Out> {
  const { directory, ...memo } = options;
  return (inner: Executor<R, M, Op, Out>) =>
    withoutSession<R, M, Op, Out>(withMemoize<R, M, Op, Out>({ ...memo, cache: new FileMemoCache(directory) }, inner));
}
