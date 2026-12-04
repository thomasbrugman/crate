import { describe, expect, it } from "vite-plus/test";

import {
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
