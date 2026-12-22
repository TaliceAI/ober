import { describe, expect, it } from "bun:test";
import { openCommands, openWithSystem } from "./system-open.ts";

function recorder(codes: number[]) {
  const calls: string[][] = [];
  return {
    calls,
    run: async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return codes.shift() ?? 0;
    },
  };
}

describe("openWithSystem", () => {
  it("opens files with the default viewer on macOS", async () => {
    const r = recorder([0]);
    const result = await openWithSystem("/p/a.mp4", false, {
      platform: "darwin",
      run: r.run,
    });
    expect(result.action).toBe("opened");
    expect(r.calls).toEqual([["open", "/p/a.mp4"]]);
  });

  it("reveals the file in the explorer when no viewer can open it", async () => {
    const r = recorder([1, 0]);
    const result = await openWithSystem("/p/data.bin", false, {
      platform: "darwin",
      run: r.run,
    });
    expect(result.action).toBe("revealed");
    expect(r.calls).toEqual([
      ["open", "/p/data.bin"],
      ["open", "-R", "/p/data.bin"],
    ]);
  });

  it("opens directories in the file explorer without a reveal fallback", async () => {
    const r = recorder([1]);
    const result = await openWithSystem("/p/output", true, {
      platform: "linux",
      run: r.run,
    });
    expect(result.action).toBe("failed");
    expect(r.calls).toEqual([["xdg-open", "/p/output"]]);
  });

  it("never routes paths through a shell on Windows", () => {
    const file = openCommands("C:\\p\\a&b.mp4", false, "win32");
    expect(file.open.cmd).toBe("rundll32.exe");
    expect(file.reveal?.args).toEqual(["/select,C:\\p\\a&b.mp4"]);
    expect(openCommands("C:\\p", true, "win32").open.cmd).toBe("explorer.exe");
    expect(openCommands("/p/a.png", false, "linux").reveal?.args).toEqual([
      "/p",
    ]);
  });
});
