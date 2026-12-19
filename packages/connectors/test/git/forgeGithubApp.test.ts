/**
 * A sign-in through JaiRA's GitHub App sees only the repositories the app is installed on, so its
 * check says where the app is installed on the signed-in account: for every repository, for those
 * picked, or not at all (the person, 2026-12-04: "I want this app to be able to access the users repos
 * without having to do anything special whenever they add a new repo").
 *
 * The HTTP is a stub answering `/user` and `/user/installations` alone: nothing reaches a network.
 */
import { describe, expect, it } from "vitest";
import { checkForges, type ForgeHttp, type ForgeRequest, type ForgeResponse } from "../../src/git/index.js";
import { connections, envSecrets, hostGithubApp } from "./support.js";

const json = (status: number, body: unknown): ForgeResponse => ({ status, headers: { "content-type": "application/json" }, body });

/** `/user` is @samstudio; `/user/installations` answers `installations`. Every request is kept. */
function github(installations: ForgeResponse): { http: ForgeHttp; asked: string[] } {
  const asked: string[] = [];
  const http: ForgeHttp = async (request: ForgeRequest) => {
    const path = new URL(request.url).pathname;
    asked.push(path);
    if (path === "/user") return json(200, { login: "samstudio", name: "Sam" });
    if (path === "/user/installations") return installations;
    throw new Error(`no stub for ${request.method} ${request.url}`);
  };
  return { http, asked };
}

const install = (login: string, selection: "all" | "selected", id: number) => ({
  id,
  account: { login, type: "User" },
  repository_selection: selection,
  html_url: `https://github.com/settings/installations/${id}`,
});

describe("a GitHub sign-in through JaiRA's GitHub App", () => {
  const only = { forges: { gitlab: { enabled: false } } };
  const options = (http: ForgeHttp, signedIn = true) => ({
    http,
    secrets: envSecrets({ GITHUB_TOKEN: "ghu_app" }),
    githubApp: hostGithubApp,
    ...(signedIn ? { signedIn: (name: string) => (name === "GITHUB_TOKEN" ? ("environment" as const) : undefined) } : {}),
  });
  const githubOf = async (http: ForgeHttp, integrations: Parameters<typeof connections>[0] = only, signedIn = true) =>
    (await checkForges(connections(integrations), options(http, signedIn))).find((check) => check.name === "github")!;

  it("says an install on every repository covers them all, new ones included", async () => {
    const { http } = github(json(200, { total_count: 1, installations: [install("samstudio", "all", 7)] }));
    expect(await githubOf(http)).toMatchObject({ status: "ok", githubApp: { app: "jairaapp", install: "all", url: "https://github.com/settings/installations/7" } });
  });

  it("says an install on picked repositories, with that install's settings as where to choose more", async () => {
    // An organisation's install is not the account's: the person's own decides.
    const { http } = github(json(200, { total_count: 2, installations: [install("acme", "all", 3), install("SamStudio", "selected", 7)] }));
    expect(await githubOf(http)).toMatchObject({ status: "ok", githubApp: { install: "selected", url: "https://github.com/settings/installations/7" } });
  });

  it("says an app not installed on the account, with the app's install page", async () => {
    const { http } = github(json(200, { total_count: 0, installations: [] }));
    expect(await githubOf(http)).toMatchObject({ status: "ok", githubApp: { install: "missing", url: "https://github.com/apps/jairaapp/installations/new" } });
  });

  it("says nothing of an app for a token that is not the app's — GitHub refuses it the installs (403)", async () => {
    const { http } = github(json(403, { message: "You must authenticate with an access token authorized to a GitHub App in order to list installations" }));
    const check = await githubOf(http);
    expect(check.status).toBe("ok");
    expect(check.githubApp).toBeUndefined();
  });

  it("keeps the connection working, and says it could not tell, when the installs cannot be read", async () => {
    const { http } = github(json(502, { message: "Bad Gateway" }));
    expect(await githubOf(http)).toMatchObject({ status: "ok", githubApp: { install: "unknown", url: "https://github.com/apps/jairaapp/installations/new" } });
  });

  it("asks nothing of a token pasted by hand, or of a connection signing in through an app of its own", async () => {
    const pasted = github(json(200, { installations: [] }));
    expect((await githubOf(pasted.http, only, false)).githubApp).toBeUndefined();
    expect(pasted.asked).toEqual(["/user"]);
    const own = github(json(200, { installations: [] }));
    expect((await githubOf(own.http, { forges: { gitlab: { enabled: false }, github: { oauthClientId: "Ov23liSomebodyElse" } } })).githubApp).toBeUndefined();
    expect(own.asked).toEqual(["/user"]);
  });
});
