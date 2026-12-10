# @declarative-ai/exec

The one execution seam - Executor.start(op, ctx) - with handles, composition, memoization, AIMD rate limiting, deadlines, retry, and append-only sessions.

One seam, `Executor.start(op, ctx)`. It knows nothing about LLMs, validation, permissions, or filesystems; those declare their own seams by augmenting `ExecServices`.

```bash
npm i @declarative-ai/exec
```

## A memo on disk

`@declarative-ai/exec/file-memo` (Node only) keeps a model's answers in a folder, so the same question is
answered once across runs and processes: `compose(model).with(withFileMemo({ directory, namespace }))`.
It is `withMemoize` over a `FileMemoCache` (one JSON file per key, written whole), behind
`withoutSession`, which drops `ctx.session` so a fresh session id from the engine does not change the key.

## Where it sits

Depends on `@declarative-ai/json`, `@declarative-ai/ops`.
It has no dependencies outside the workspace.

## Documentation

- [README](https://github.com/ofersadgat/declarative-ai#readme) — the package graph and how the pieces compose
- [API.md](https://github.com/ofersadgat/declarative-ai/blob/main/API.md) — the full API
- [DESIGN.md](https://github.com/ofersadgat/declarative-ai/blob/main/DESIGN.md) — why the packages split where they do

## License

MIT
