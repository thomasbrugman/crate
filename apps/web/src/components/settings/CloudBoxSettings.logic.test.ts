import { describe, expect, it } from "vite-plus/test";

import {
  boxAgeText,
  boxCapText,
  cloudBoxRowStatus,
  cloudBoxStopMentionsLogin,
  credentialFailure,
  endingText,
  parseRepoList,
  tokenFormProblem,
  tokenScopeFromForm,
} from "./CloudBoxSettings.logic";

describe("parseRepoList", () => {
  it("splits on lines, commas and spaces and drops empties and duplicates", () => {
    expect(parseRepoList("Acme/App\n acme/app, acme/web  \n\n")).toEqual(["Acme/App", "acme/web"]);
  });
});

describe("tokenFormProblem", () => {
  const base = { label: "work", value: "ghp_x", scopeKind: "all", repoText: "" } as const;
  it("accepts a complete form", () => {
    expect(tokenFormProblem(base)).toBeNull();
  });
  it("names the first missing field", () => {
    expect(tokenFormProblem({ ...base, label: "  " })).toBe("label");
    expect(tokenFormProblem({ ...base, value: "" })).toBe("value");
  });
  it("needs well-formed repositories only for the specific-repos scope", () => {
    expect(tokenFormProblem({ ...base, repoText: "not a repo" })).toBeNull();
    expect(tokenFormProblem({ ...base, scopeKind: "repos", repoText: "" })).toBe("repos");
    expect(tokenFormProblem({ ...base, scopeKind: "repos", repoText: "nope" })).toBe("repo-format");
    expect(tokenFormProblem({ ...base, scopeKind: "repos", repoText: "acme/app" })).toBeNull();
  });
});

describe("tokenScopeFromForm", () => {
  it("carries the repository list only for the specific-repos scope", () => {
    expect(tokenScopeFromForm("repos", "acme/app\nacme/web")).toEqual({
      kind: "repos",
      repos: ["acme/app", "acme/web"],
    });
    expect(tokenScopeFromForm("private", "acme/app")).toEqual({ kind: "private" });
  });
});

describe("endingText", () => {
  it("is null when no last four characters were kept", () => {
    expect(endingText(undefined)).toBeNull();
    expect(endingText("")).toBeNull();
    expect(endingText("1234")).toBe("1234");
  });
});

describe("credentialFailure", () => {
  it("separates storage trouble from a rejected input", () => {
    expect(credentialFailure({ reason: "storage" })).toBe("storage");
    expect(credentialFailure({ reason: "invalid-value" })).toBe("invalid");
  });
});

describe("boxAgeText", () => {
  it("counts minutes, then hours, then days", () => {
    expect(boxAgeText(0, 90_000)).toBe("1 min");
    expect(boxAgeText(0, 3 * 3_600_000)).toBe("3 h");
    expect(boxAgeText(0, 50 * 3_600_000)).toBe("2 d");
    expect(boxAgeText(10_000, 0)).toBe("0 min");
  });
});

describe("boxCapText", () => {
  it("counts running Boxes only and flags the cap", () => {
    const boxes = [{ status: "running" }, { status: "paused" }, { status: "unknown" }] as const;
    expect(boxCapText({ boxes, cap: 2 })).toEqual({ running: 1, cap: 2, atCap: false });
    expect(boxCapText({ boxes: [{ status: "running" }], cap: 1 }).atCap).toBe(true);
  });
});

describe("cloudBoxRowStatus", () => {
  it("puts a pending sign-in ahead of the raw status", () => {
    expect(cloudBoxRowStatus({ status: "running", loginPending: true })).toBe("waiting-for-login");
    expect(cloudBoxRowStatus({ status: "running", loginPending: true, holdsLogin: true })).toBe(
      "waiting-for-login",
    );
  });

  it("marks a running box that holds a ChatGPT session", () => {
    expect(cloudBoxRowStatus({ status: "running", holdsLogin: true })).toBe("running-signed-in");
    expect(cloudBoxRowStatus({ status: "running" })).toBe("running");
    expect(cloudBoxRowStatus({ status: "running", holdsLogin: false })).toBe("running");
  });

  it("passes paused and unknown through", () => {
    expect(cloudBoxRowStatus({ status: "paused" })).toBe("paused");
    expect(cloudBoxRowStatus({ status: "unknown", holdsLogin: true })).toBe("unknown");
  });
});

describe("cloudBoxStopMentionsLogin", () => {
  it("is true only for a box holding a ChatGPT session", () => {
    expect(cloudBoxStopMentionsLogin({ holdsLogin: true })).toBe(true);
    expect(cloudBoxStopMentionsLogin({ holdsLogin: false })).toBe(false);
    expect(cloudBoxStopMentionsLogin({})).toBe(false);
  });
});
