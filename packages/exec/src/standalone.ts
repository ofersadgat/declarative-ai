/**
 * A call that stands alone: its executor never sees the session the engine opened around it.
 *
 * The memo folds `ctx.session.id` into its key ({@link memoKey} `sessionRef`), which is right for a
 * conversation — the answer depends on where in it the call runs. A host whose every prompt stands on
 * its own has no conversation, though, and the engine still opens a session per state with a new id on
 * every run: left in place it turns every lookup of a durable memo into a miss (topodiff, which keeps
 * its model answers across runs, found its cache never hit). Placed OUTSIDE `withMemoize`, so the key
 * is taken without it.
 */
import type { InlineFamily, Operation, ResolvedValue } from "@declarative-ai/ops";
import type { ExecMetrics, Executor, ExecutorWrapper, ExecServices } from "./contract.js";
import { forwardCapabilitiesFor } from "./contract.js";
import { curryOrApply } from "./wrappers.js";

export function withoutSession<R extends ExecServices = ExecServices, M extends ExecMetrics = ExecMetrics, Op = Operation<InlineFamily>, Out = ResolvedValue>(): ExecutorWrapper<R, R, M, Op, Out>;
export function withoutSession<R extends ExecServices = ExecServices, M extends ExecMetrics = ExecMetrics, Op = Operation<InlineFamily>, Out = ResolvedValue>(inner: Executor<R, M, Op, Out>): Executor<R, M, Op, Out>;
export function withoutSession<R extends ExecServices = ExecServices, M extends ExecMetrics = ExecMetrics, Op = Operation<InlineFamily>, Out = ResolvedValue>(
  inner?: Executor<R, M, Op, Out>,
): ExecutorWrapper<R, R, M, Op, Out> | Executor<R, M, Op, Out> {
  const wrap: ExecutorWrapper<R, R, M, Op, Out> = (exec) => ({
    capabilities: exec.capabilities,
    metrics: exec.metrics,
    ...forwardCapabilitiesFor(exec as unknown as Executor<R, M, Op>),
    start: (op, ctx) => {
      const { session: _session, ...rest } = ctx;
      return exec.start(op, rest as R);
    },
  });
  return curryOrApply<R, R, M, Op, Out>(wrap, inner);
}
