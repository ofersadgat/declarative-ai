# @declarative-ai/connectors

GitHub and GitLab connectors: one provider per forge over an injectable transport, connections checked against the host, and the browser sign-in.

The same `GitHubProvider` or `GitLabProvider` lists repositories and branches, reads files at a ref,
opens, reads, comments on and merges merge requests (pull requests on GitHub), compares commits, and
reads pipelines, jobs, logs and artifacts - whichever way it reaches the forge. The way in is a
`ForgeHttp`: a token over `fetch` (`fetchForgeHttp`), or the signed-in `gh`/`glab` command line
(`cliForgeHttp`), so nothing above the transport knows which.

```bash
npm i @declarative-ai/connectors
```

## A connection, a provider, a check

```ts
import { checkForges, forgeAccess } from "@declarative-ai/connectors";

const integrations = { forges: { github: { provider: "github", host: "github.com", credential: "GITHUB_TOKEN" } } };
const secrets = { lookup: (name: string) => (process.env[name] ? { source: "environment", value: process.env[name]! } : undefined) };

const { provider } = forgeAccess(integrations, "github.com", { secrets, cli: {} });
const checks = await checkForges(integrations, { secrets });
```

A connection NAMES its token (`credential`) and never holds it. What is the host's comes in through
`ForgeOptions`:

| Port | What the host supplies |
| --- | --- |
| `secrets: CredentialLookup` | its secret store: a token by name, with where it came from |
| `cli: { run?: CliRun }` | how `gh`/`glab` are started (default: `runCli`, a plain spawn) - for a connection with no token |
| `http: ForgeHttp` | the transport (default: `fetchForgeHttp`); every test injects one |
| `isOwn`, `userAgent` | which comments are the app's own (a marker it signs with), and its `User-Agent` |
| `signedIn`, `githubApp` | where a browser sign-in stored a token, and the GitHub App a connection signs in through |
| `places` | where, in the host's own words, connections are set up and tokens looked for |

## Signing in through the browser

`deviceFlowEndpoints`, `requestDeviceCode`, `pollDeviceToken` and `refreshDeviceToken` run OAuth's
device authorization grant (RFC 8628), pure over the transport and the clock. Nothing is stored: what
to do with the token is the caller's.

## Entry points

- `@declarative-ai/connectors` - everything, for Node.
- `@declarative-ai/connectors/model` - the vocabulary (requests, threads, pipelines, a git remote read
  as a host and a project, connections and their checks), browser-safe.

## Where it sits

Stands alone: no other package here, and no dependencies outside Node.

## Documentation

- [README](https://github.com/ofersadgat/declarative-ai#readme) - the package graph and how the pieces compose
- [API.md](https://github.com/ofersadgat/declarative-ai/blob/main/API.md) - the full API
- [DESIGN.md](https://github.com/ofersadgat/declarative-ai/blob/main/DESIGN.md) - why the packages split where they do

## License

MIT