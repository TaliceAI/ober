import { describe, expect, it } from "bun:test";
import { resolveProjectDir, resolveResume } from "./index.ts";

describe("resolveProjectDir", () => {
  it("uses npm_config_local_prefix when launched via bun dev from a subdirectory", () => {
    const dir = resolveProjectDir(
      ["bun", "index.ts"],
      { npm_config_local_prefix: "/repo/workspaces/primes" },
      "/repo",
    );
    expect(dir).toBe("/repo/workspaces/primes");
  });

  it("prefers INIT_CWD when set by package managers", () => {
    const dir = resolveProjectDir(
      ["bun", "index.ts"],
      {
        INIT_CWD: "/repo/workspaces/primes",
        npm_config_local_prefix: "/repo",
      },
      "/repo",
    );
    expect(dir).toBe("/repo/workspaces/primes");
  });

  it("falls back to cwd when launched directly without script runner env vars", () => {
    const dir = resolveProjectDir(
      ["bun", "index.ts"],
      {},
      "/repo/workspaces/primes",
    );
    expect(dir).toBe("/repo/workspaces/primes");
  });

  it("resolves explicit CLI path argument relative to launch directory", () => {
    const dir = resolveProjectDir(
      ["bun", "index.ts", "../hoover"],
      { npm_config_local_prefix: "/repo/workspaces/primes" },
      "/repo",
    );
    expect(dir).toBe("/repo/workspaces/hoover");
  });
});

describe("resolveResume", () => {
  const dirOf = (...args: string[]) =>
    resolveProjectDir(["bun", "index.ts", ...args], {}, "/repo");
  const resumeOf = (...args: string[]) =>
    resolveResume(["bun", "index.ts", ...args]);

  it("separates the flag from the project folder", () => {
    expect(resumeOf()).toBeUndefined();
    expect(resumeOf("--resume")).toBe(true);
    expect(dirOf("--resume")).toBe("/repo");
    expect(resumeOf("film", "--resume", "ses_1")).toBe("ses_1");
    expect(dirOf("film", "--resume", "ses_1")).toBe("/repo/film");
    expect(resumeOf("--resume", "film")).toBe(true);
    expect(dirOf("--resume", "film")).toBe("/repo/film");
  });
});
