/**
 * The forge package: the model's pure readers, the command-line transport, and what a review reads and
 * posts through each provider. The providers answer from recorded responses, keyed by method and URL.
 */
import { describe, expect, it } from "vitest";
import {
  GitHubProvider,
  GitLabProvider,
  GitError,
  cliEndpointOf,
  cliGitEnv,
  cliForgeHttp,
  parseIncluded,
  parseRemotes,
  parseRemoteUrl,
  parseRequestLink,
  providerOfHost,
  runGit,
  tokenGitEnv,
  type CliRun,
  type ForgeHttp,
  type ForgeRequest,
} from "../../src/git/index.js";

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };

/** A transport that answers from `answers` by `METHOD url`, and keeps what was sent. */
function recorded(answers: Record<string, Answer>): ForgeHttp & { sent: ForgeRequest[] } {
  const sent: ForgeRequest[] = [];
  const http = async (request: ForgeRequest) => {
    sent.push(request);
    const answer = answers[`${request.method} ${request.url}`];
    if (answer === undefined) return { status: 404, headers: {}, body: { message: `no answer for ${request.method} ${request.url}` } };
    return { status: answer.status ?? 200, headers: answer.headers ?? {}, body: answer.body ?? null };
  };
  return Object.assign(http, { sent });
}

describe("the model", () => {
  it("reads a remote URL in each spelling git accepts", () => {
    expect(parseRemoteUrl("git@gitlab.com:mistlabs/jaira.git")).toEqual({ host: "gitlab.com", project: "mistlabs/jaira" });
    expect(parseRemoteUrl("ssh://git@gitlab.com:2222/mistlabs/jaira.git")).toEqual({ host: "gitlab.com", project: "mistlabs/jaira" });
    expect(parseRemoteUrl("https://github.com/ofersadgat/JaiRA.git")).toEqual({ host: "github.com", project: "ofersadgat/JaiRA" });
    expect(parseRemoteUrl("C:/repos/bare.git")).toBeUndefined();
  });

  it("reads a request's link, or its bare number", () => {
    expect(parseRequestLink("!12")).toEqual({ number: 12 });
    expect(parseRequestLink("https://gitlab.example.com/a/b/c/-/merge_requests/7")).toEqual({ provider: "gitlab", host: "gitlab.example.com", project: "a/b/c", number: 7 });
    expect(parseRequestLink("https://github.com/o/r/pull/3/files")).toEqual({ provider: "github", host: "github.com", project: "o/r", number: 3 });
    expect(parseRequestLink("not a link")).toBeUndefined();
  });

  it("says a host's provider only when its name does", () => {
    expect(providerOfHost("gitlab.example.com")).toBe("gitlab");
    expect(providerOfHost("https://github.com/")).toBe("github");
    expect(providerOfHost("git.example.com")).toBeUndefined();
  });
});

describe("the command-line transport", () => {
  it("maps a provider's URL to the endpoint gh or glab takes", () => {
    expect(cliEndpointOf("https://api.github.com/repos/o/r/pulls?state=open", "github.com")).toBe("repos/o/r/pulls?state=open");
    expect(cliEndpointOf("https://api.github.com/graphql", "github.com")).toBe("graphql");
    expect(cliEndpointOf("https://gitlab.com/api/v4/projects/1", "gitlab.com")).toBe("projects/1");
    expect(cliEndpointOf("https://elsewhere.com/api/v4/projects/1", "gitlab.com")).toBeUndefined();
  });

  it("reads what --include printed: status, headers, body", () => {
    const printed = new TextEncoder().encode('HTTP/2.0 200 OK\nEtag: "x"\r\nContent-Type: application/json\r\n\r\n{"a":1}');
    expect(parseIncluded(printed)).toEqual({ status: 200, headers: { etag: '"x"', "content-type": "application/json" }, body: { a: 1 } });
  });

  it("runs the command line with the body on stdin and no token", async () => {
    const ran: Array<{ command: string; args: readonly string[]; stdin?: string }> = [];
    const run: CliRun = async (command, args, options) => {
      ran.push({ command, args, ...(options.stdin !== undefined ? { stdin: options.stdin } : {}) });
      return { code: 0, stdout: new TextEncoder().encode('HTTP/2.0 201 Created\n\n{"id":5}'), stderr: "" };
    };
    const http = cliForgeHttp("gitlab", "gitlab.com", { run });
    const answer = await http({ method: "POST", url: "https://gitlab.com/api/v4/projects/1/notes", headers: { Authorization: "Bearer x" }, body: { body: "hi" } });
    expect(answer).toMatchObject({ status: 201, body: { id: 5 } });
    expect(ran[0]!.command).toBe("glab");
    expect(ran[0]!.args.join(" ")).not.toMatch(/authorization/i);
    expect(ran[0]!.stdin).toBe('{"body":"hi"}');
  });

  it("says when the command line is not signed in", async () => {
    const run: CliRun = async () => ({ code: 4, stdout: new Uint8Array(), stderr: "To get started with GitHub CLI, please run:  gh auth login" });
    await expect(cliForgeHttp("github", "github.com", { run })({ method: "GET", url: "https://api.github.com/user", headers: {} })).rejects.toThrow(/not signed in/);
  });
});

const GL = "https://gitlab.com/api/v4/projects/g%2Fp/merge_requests";

describe("GitLab, as a review reads it", () => {
  const provider = (answers: Record<string, Answer>) => {
    const http = recorded(answers);
    return { http, forge: new GitLabProvider({ host: "gitlab.com", token: "", http, isOwn: (body) => body.includes("<!-- mine -->") }) };
  };

  it("finds the open request for a branch before a closed one", async () => {
    const { forge } = provider({
      [`GET ${GL}?source_branch=feat%2Fx&state=all&order_by=updated_at&per_page=10`]: { body: [{ iid: 3, state: "merged" }, { iid: 4, state: "opened" }] },
    });
    expect(await forge.findRequest("g/p", "feat/x")).toBe(4);
  });

  it("reads a request's detail with its refs and pipeline", async () => {
    const { forge } = provider({
      [`GET ${GL}/4`]: {
        body: {
          web_url: "https://gitlab.com/g/p/-/merge_requests/4",
          title: "T",
          description: "D",
          state: "opened",
          draft: false,
          author: { username: "ann" },
          source_branch: "feat",
          target_branch: "main",
          labels: ["bug"],
          reviewers: [{ username: "bob" }],
          updated_at: "2026-12-01",
          head_pipeline: { status: "success", web_url: "https://gitlab.com/p/1" },
          diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" },
        },
      },
    });
    expect(await forge.requestDetail("g/p", 4)).toEqual({
      number: 4,
      url: "https://gitlab.com/g/p/-/merge_requests/4",
      title: "T",
      description: "D",
      state: "opened",
      draft: false,
      author: "ann",
      source: "feat",
      target: "main",
      labels: ["bug"],
      reviewers: ["bob"],
      updatedAt: "2026-12-01",
      pipeline: { status: "success", url: "https://gitlab.com/p/1" },
      refs: { base: "b", start: "s", head: "h" },
    });
  });

  it("reads discussions with their position and whether they are resolved", async () => {
    const { forge } = provider({
      [`GET ${GL}/4/discussions?per_page=100&page=1`]: {
        body: [
          {
            id: "d1",
            notes: [
              { id: 1, body: "on a line", author: { username: "ann" }, created_at: "t1", resolvable: true, resolved: true, resolved_by: { username: "bob" }, position: { base_sha: "b", head_sha: "h", old_path: "a.ts", new_path: "a.ts", new_line: 7, old_line: null } },
              { id: 2, body: "reply", author: { username: "bob" }, created_at: "t2", resolvable: true, resolved: true },
            ],
          },
          { id: "d2", notes: [{ id: 3, system: true, body: "changed the title" }] },
        ],
      },
    });
    expect(await forge.discussions("g/p", 4)).toEqual([
      {
        id: "d1",
        notes: [
          { id: "1", author: "ann", body: "on a line", at: "t1" },
          { id: "2", author: "bob", body: "reply", at: "t2" },
        ],
        position: { base: "b", head: "h", oldPath: "a.ts", newPath: "a.ts", newLine: 7 },
        resolved: true,
        resolvedBy: "bob",
      },
    ]);
  });

  it("places a comment on a line by the request's refs", async () => {
    const { forge, http } = provider({ [`POST ${GL}/4/discussions`]: { status: 201, body: { id: "d9", notes: [{ id: 90 }] } } });
    const made = await forge.commentOnLine("g/p", 4, { base: "b", start: "s", head: "h" }, { path: "a.ts", line: 7, oldLine: 6, side: "new" }, "look");
    expect(made).toEqual({ discussionId: "d9", noteId: "90" });
    expect(http.sent[0]!.body).toEqual({ body: "look", position: { position_type: "text", base_sha: "b", start_sha: "s", head_sha: "h", new_path: "a.ts", old_path: "a.ts", old_line: 6, new_line: 7 } });
  });

  it("replies, and resolves and reopens a discussion", async () => {
    const { forge, http } = provider({
      [`POST ${GL}/4/discussions/d1/notes`]: { status: 201, body: { id: 11 } },
      [`PUT ${GL}/4/discussions/d1?resolved=true`]: { body: {} },
      [`PUT ${GL}/4/discussions/d1?resolved=false`]: { body: {} },
    });
    expect(await forge.replyTo("g/p", 4, "d1", "ok")).toEqual({ noteId: "11" });
    await forge.setResolved("g/p", 4, "d1", true);
    await forge.setResolved("g/p", 4, "d1", false);
    expect(http.sent.map((sent) => sent.method)).toEqual(["POST", "PUT", "PUT"]);
  });

  it("says who it speaks as, with the email a commit would carry", async () => {
    const { forge } = provider({ [`GET https://gitlab.com/api/v4/user`]: { body: { username: "ann", name: "Ann", commit_email: "ann@example.com", email: "other@example.com" } } });
    expect(await forge.account()).toEqual({ login: "ann", name: "Ann", email: "ann@example.com" });
  });
});

const GH = "https://api.github.com/repos/o/r";

describe("GitHub, as a review reads it", () => {
  const provider = (answers: Record<string, Answer>) => {
    const http = recorded(answers);
    return { http, forge: new GitHubProvider({ host: "github.com", token: "", http }) };
  };

  it("lists open requests, a fork's marked", async () => {
    const { forge } = provider({
      [`GET ${GH}/pulls?state=open&sort=updated&direction=desc&per_page=50`]: {
        body: [
          { number: 1, html_url: "u1", title: "a", user: { login: "x" }, head: { ref: "f", repo: { full_name: "o/r" } }, base: { ref: "main" }, draft: false, updated_at: "t" },
          { number: 2, html_url: "u2", title: "b", user: { login: "y" }, head: { ref: "g", repo: { full_name: "fork/r" } }, base: { ref: "main" }, draft: true, updated_at: "t" },
        ],
      },
    });
    expect((await forge.openRequests("o/r")).map((row) => [row.number, row.fork, row.draft])).toEqual([
      [1, false, false],
      [2, true, true],
    ]);
  });

  it("threads review comments, marks the resolved ones, and adds the request's own comments", async () => {
    const { forge } = provider({
      [`GET ${GH}/pulls/5`]: { body: { base: { sha: "B" }, head: { sha: "H" } } },
      [`GET ${GH}/pulls/5/comments?per_page=100`]: {
        body: [
          { id: 10, user: { login: "ann" }, body: "here", created_at: "t1", path: "a.ts", original_line: 4, side: "RIGHT", original_commit_id: "H0" },
          { id: 11, in_reply_to_id: 10, user: { login: "bob" }, body: "yes", created_at: "t2", path: "a.ts" },
        ],
      },
      ["POST https://api.github.com/graphql"]: {
        body: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ id: "T1", isResolved: true, resolvedBy: { login: "bob" }, comments: { nodes: [{ databaseId: 10 }] } }] } } } } },
      },
      [`GET ${GH}/issues/5/comments?per_page=100`]: { body: [{ id: 20, user: { login: "cy" }, body: "overall", created_at: "t3" }] },
    });
    expect(await forge.discussions("o/r", 5)).toEqual([
      {
        id: "10",
        position: { base: "B", head: "H0", oldPath: "a.ts", newPath: "a.ts", newLine: 4 },
        notes: [
          { id: "10", author: "ann", body: "here", at: "t1" },
          { id: "11", author: "bob", body: "yes", at: "t2" },
        ],
        resolved: true,
        resolvedBy: "bob",
      },
      { id: "issue:20", notes: [{ id: "20", author: "cy", body: "overall", at: "t3" }] },
    ]);
  });

  it("comments on a file, and on the request as a whole", async () => {
    const { forge, http } = provider({
      [`POST ${GH}/pulls/5/comments`]: { status: 201, body: { id: 30 } },
      [`POST ${GH}/issues/5/comments`]: { status: 201, body: { id: 31 } },
    });
    expect(await forge.commentOnFile("o/r", 5, { base: "", start: "", head: "H" }, "a.ts", "about this file")).toEqual({ discussionId: "30", noteId: "30" });
    expect(http.sent[0]!.body).toEqual({ body: "about this file", commit_id: "H", path: "a.ts", subject_type: "file" });
    expect(await forge.commentOnRequest("o/r", 5, "overall")).toEqual({ discussionId: "issue:31", noteId: "31" });
  });

  it("replies on a thread and on the request, each where it lives", async () => {
    const { forge, http } = provider({
      [`POST ${GH}/pulls/5/comments/10/replies`]: { status: 201, body: { id: 40 } },
      [`POST ${GH}/issues/5/comments`]: { status: 201, body: { id: 41 } },
    });
    expect(await forge.replyTo("o/r", 5, "10", "a")).toEqual({ noteId: "40" });
    expect(await forge.replyTo("o/r", 5, "issue:20", "b")).toEqual({ noteId: "41" });
    expect(http.sent.map((sent) => sent.url)).toEqual([`${GH}/pulls/5/comments/10/replies`, `${GH}/issues/5/comments`]);
  });

  it("reopens a thread by its first comment, through GraphQL", async () => {
    const { forge, http } = provider({
      ["POST https://api.github.com/graphql"]: {
        body: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ id: "T1", isResolved: true, comments: { nodes: [{ databaseId: 10 }] } }] } } }, unresolveReviewThread: { thread: { id: "T1" } } } },
      },
    });
    await forge.setResolved("o/r", 5, "10", false);
    const mutation = http.sent[1]!.body as { query: string; variables: Record<string, unknown> };
    expect(mutation.query).toMatch(/unresolveReviewThread/);
    expect(mutation.variables).toEqual({ thread: "T1" });
    await expect(forge.setResolved("o/r", 5, "99", true)).rejects.toThrow(/no review thread/);
  });
});

describe("git itself", () => {
  it("reads a repository's remotes as forges, origin first", () => {
    const listed = [
      "gitlab\tgit@gitlab.com:mistlabs/jaira.git (fetch)",
      "gitlab\tgit@gitlab.com:mistlabs/jaira.git (push)",
      "origin\thttps://github.com/ofersadgat/JaiRA.git (fetch)",
      "local\tC:/repos/bare.git (fetch)",
    ].join("\r\n");
    expect(parseRemotes(listed)).toEqual([
      { name: "origin", url: "https://github.com/ofersadgat/JaiRA.git", host: "github.com", project: "ofersadgat/JaiRA", provider: "github" },
      { name: "gitlab", url: "git@gitlab.com:mistlabs/jaira.git", host: "gitlab.com", project: "mistlabs/jaira", provider: "gitlab" },
      { name: "local", url: "C:/repos/bare.git" },
    ]);
  });

  it("signs git in with a token through its environment, never its command line", () => {
    const env = tokenGitEnv("gitlab", "secret", "https://gitlab.com/g/p.git");
    expect(env["GIT_CONFIG_KEY_0"]).toBe("http.https://gitlab.com/.extraHeader");
    expect(Buffer.from(env["GIT_CONFIG_VALUE_0"]!.replace("Authorization: Basic ", ""), "base64").toString()).toBe("oauth2:secret");
    expect(cliGitEnv("github", "https://github.com/o/r.git")).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_1: "!gh auth git-credential",
    });
  });

  it("runs git in a repository, and says git's own words when it fails", async () => {
    expect((await runGit(".", ["rev-parse", "--is-inside-work-tree"])).trim()).toBe("true");
    await expect(runGit(".", ["rev-parse", "--verify", "no-such-ref-anywhere"])).rejects.toThrow(GitError);
  });
});
