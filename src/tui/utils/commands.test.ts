import { describe, expect, it } from "bun:test";
import { parseChatCommand } from "./commands.ts";

describe("parseChatCommand", () => {
  it("parses compact and rewind", () => {
    expect(parseChatCommand(" /compact ")).toEqual({
      type: "compact",
      tags: [],
    });
    expect(parseChatCommand("/compact run_command error path:a.mp4")).toEqual({
      type: "compact",
      tags: ["tool:run_command", "error", "path:a.mp4"],
    });
    expect(parseChatCommand("/rewind")).toEqual({ type: "rewind" });
  });

  it("leaves other prompts to the agent", () => {
    for (const text of [
      "/assets/clip.mp4 is too dark",
      "/compactor",
      "compact",
    ]) {
      expect(parseChatCommand(text)).toBeUndefined();
    }
  });
});
