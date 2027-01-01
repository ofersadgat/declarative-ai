# @declarative-ai/llm

One structured LLM call, end to end and executor-free: model routing across Anthropic and OpenRouter, streaming with cache-split cost accounting, and per-provider schema and reasoning adaptation.

The direct call path is executor-free: `executeLlmCall(definition, environment)` needs nothing but this package and `@declarative-ai/json`, so installing it installs no ajv.

```bash
npm i @declarative-ai/llm
```

## Names

`@declarative-ai/llm/names` (pure, browser-safe) is one way to say what answers a call, wherever a model goes:

- an **alias** starts from a name, from any model of a type, or from a workflow, and says what is set over it;
- a **family** is a type and lines, "when x, then y", the last with no `when`;
- `a/b` lays `b` over `a`, field by field. Agents, permission sets, routes and models can be pieces too.

```json
"aliases":  { "deep": { "from": "claude-opus-5-6", "set": { "reasoning": { "effort": "high" } } } },
"families": { "text": { "type": "text", "lines": [{ "when": { "left": "deep", "under": 10 }, "then": "local/qwen3" }, { "then": "deep" }] } }
```

`resolveNames(written, names, { facts })` says what a name comes to, which name set each field, and why each
line before the chosen one did not hold. A fact nobody knows never makes a line hold. A chosen model that can't
answer is refused, naming the line; nothing goes on to the next by itself. `readMentions` reads the @s of a
message, `grownStack` keeps a conversation's names from piling up, and `workflowFit` says whether a workflow can
stand for a type. `withNames` in `@declarative-ai/promptop` applies names to a call: put it outside the router,
the repair loop and the memo.

`./presets` is the form before this one. `movedNames` says one settings layer's `presets` and default settings as aliases and families, for an app's move. `tryNames(message, names, facts)` says what a message would come to with nothing sent, for a settings page.

## The models block

`@declarative-ai/llm/models-config` reads an app's `models` settings block the same way in every app: `routes` says how each prefix (`anthropic`, `openai`, `openrouter`, `local`, `embedded`) is reached, and `aliases` and `families` are the names above (`presets` is their old form). `parseModelsConfig(value)` refuses a field a route does not have, naming it; `modelRouterOptions(models, secret)` turns the routes into the router's options, looking each key up by the secret's name (a remote route that names none asks for its conventional variable, such as `ANTHROPIC_API_KEY`). It is pure, so a settings page can parse the block too.

## Where it sits

Depends on `@declarative-ai/json`.
Outside the workspace: `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`, `@openrouter/ai-sdk-provider`,
`ai`, `undici`.

## Running models locally

Four routes: `anthropic` and `openrouter` reach remote fleets; `local` reaches an OpenAI-compatible
server on your machine (Ollama, LM Studio, `llama-server`, vLLM) and `embedded` loads weights into this
process. The `embedded` route needs the **optional peer** `node-llama-cpp`, imported only when an
`embedded/` model is actually resolved — a consumer who never uses the route neither installs nor loads
its ~100 MB of native binaries, and bundlers never walk into it.

Beyond the router, the local half of this package is:

- **`ManagedServer`** — probe-before-spawn lifecycle for a `local` endpoint. A configured `serve` means
  "make sure one is there", not "start one": an already-running server is adopted, and `close()` stops
  only what the router itself started.
- **`WeightsStore`** — resumable downloads to a caller-supplied directory, split-model parts,
  checksum-before-publish, and `WeightsCredentialRequired` for gated repos. Needs no `node-llama-cpp`:
  provisioning weights and running them are separate jobs.
- **`ResidencyManager`** — which models are loaded, given that memory is a resource that does not
  regenerate while you wait. Shared leases, per-model queues that drain before a swap, LRU eviction of
  idle models only, and no preemption.
- **`catalogRowForGguf`** — a catalog row read out of a GGUF's header (footprint, layers, trained
  context, quantization), over a range request, so an 18 GB model can be catalogued in about a second
  without downloading it. Its zero rates are a claim: local inference is free, and a row saying so is
  what lets `costSource` report `"table"` rather than `"unknown"`.
- **`@declarative-ai/llm/engines`** — llama.cpp engines on this machine, node only. `detectMachine` reads the
  GPUs (nvidia-smi: memory, compute capability, the CUDA the driver supports) and the memory beside them;
  `listEngineBuilds` / `chooseEngineBuilds` read the prebuilt `llama-server` builds off ggml-org's and
  Unsloth's GitHub releases and rank the ones that run here, each saying why; `EngineStore` installs one
  (resumable, sha256-checked, a CUDA build's runtime unpacked beside it) into a directory the caller names
  and remembers which serves; `findEngines` finds the `llama-server`s other programs put here (Unsloth
  Studio's, with the CUDA runtime folder it needs ahead of the PATH; the PATH; Homebrew; winget);
  `findCachedGgufs` gathers the GGUFs already in Hugging Face's cache, a split model's parts as one;
  `searchHub` / `readHubRepo` find GGUF repos on Hugging Face's hub and list a repo's quants (parts
  gathered, the vision projector attached, drafters as extras) with what the cache already holds of each
  and where each would run; `downloadQuant` fetches one into that cache in huggingface_hub's own layout
  (over several connections, resumable, sha256-checked; natively over Xet where the hub keeps it there,
  every chunk another quant here already holds copied rather than fetched, else plain HTTPS ranges; into
  huggingface_hub's shared blob store, and linked from it at no cost when it is already there; a gated
  repo says where to accept its terms), `downloadRepoFiles` does the same for any files of a repo by path,
  and `removeCachedGguf` takes one out again — its links, and a shared store file only when no other repo
  still links to it;
  `hubToken` finds the token `hf auth login` left;
  `localRouteFor` is the `local` route that serves one, its placement left to llama.cpp's own `--fit`.

## Documentation

- [README](https://github.com/ofersadgat/declarative-ai#readme) — the package graph and how the pieces compose
- [API.md](https://github.com/ofersadgat/declarative-ai/blob/main/API.md) — the full API
- [DESIGN.md](https://github.com/ofersadgat/declarative-ai/blob/main/DESIGN.md) — why the packages split where they do

## License

MIT
