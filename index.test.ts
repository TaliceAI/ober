import { describe, expect, it } from "bun:test";
import { resolveProjectDir } from "./index.ts";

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
