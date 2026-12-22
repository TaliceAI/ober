import { describe, expect, it } from "bun:test";
import { createDefaultToolRegistryWithPlugins } from "../../plugins/index.ts";
import { CommandOutputBuffer } from "./command-output-buffer.ts";
import { formatToolCommandSummary } from "../components/tool-output.ts";

describe("CommandOutputBuffer", () => {
  it("accumulates multi-line chunks and preserves partial lines across chunks", () => {
    const buf = new CommandOutputBuffer();
    expect(buf.hasOutput()).toBe(false);

    buf.append("step 1\nste");
    expect(buf.hasOutput()).toBe(true);
    expect(buf.getTail(10)).toEqual({
      lines: ["step 1", "ste"],
      omittedLines: 0,
      totalLines: 2,
    });

    buf.append("p 2\n");
    expect(buf.getTail(10)).toEqual({
      lines: ["step 1", "step 2"],
      omittedLines: 0,
      totalLines: 2,
    });
  });

  it("handles ffmpeg-style standalone carriage returns without blanking the active line", () => {
    const buf = new CommandOutputBuffer();

    buf.append("Input #0, mov\n");
    buf.append("frame=   24 fps=24 time=00:00:01.00\r");
    // Trailing \r keeps the current progress line visible until overwritten
    expect(buf.getTail(10).lines).toEqual([
      "Input #0, mov",
      "frame=   24 fps=24 time=00:00:01.00",
    ]);

    buf.append("frame=   48 fps=24 time=00:00:02.00\r");
    expect(buf.getTail(10).lines).toEqual([
      "Input #0, mov",
      "frame=   48 fps=24 time=00:00:02.00",
    ]);

    buf.append("frame=   72 fps=24 time=00:00:03.00\nDone!\n");
    expect(buf.getTail(10).lines).toEqual([
      "Input #0, mov",
      "frame=   72 fps=24 time=00:00:03.00",
      "Done!",
    ]);
  });

  it("treats CRLF as a newline even when split across chunks", () => {
    const buf = new CommandOutputBuffer();
    buf.append("first\r\nsecond\r");
    buf.append("\nthird\r\n");

    expect(buf.getTail(10).lines).toEqual(["first", "second", "third"]);
  });

  it("strips ANSI escape sequences including those split across chunks", () => {
    const buf = new CommandOutputBuffer();
    buf.append("\x1b[32mgreen\x1b[0m and \x1b[1;");
    buf.append("31mred\x1b[0m\n");

    expect(buf.getTail(10).lines).toEqual(["green and red"]);
  });

  it("tracks omitted lines when exceeding display limit or maxStoredLines", () => {
    const buf = new CommandOutputBuffer({ maxStoredLines: 5 });
    for (let i = 1; i <= 8; i += 1) {
      buf.append(`line ${i}\n`);
    }

    expect(buf.getTail(3)).toEqual({
      lines: ["line 6", "line 7", "line 8"],
      omittedLines: 5,
      totalLines: 8,
    });
  });
});

describe("formatToolCommandSummary", () => {
  it("formats core tools and delegates plugin tool summaries to the plugin definition", () => {
    const registry = createDefaultToolRegistryWithPlugins();

    expect(
      formatToolCommandSummary(
        {
          id: "1",
          name: "run_command",
          args: { command: "echo hi", cwd: "scenes" },
        },
        registry.get("run_command"),
      ),
    ).toBe("$ echo hi  (cwd: scenes)");

    expect(
      formatToolCommandSummary(
        {
          id: "2",
          name: "ffmpeg_render",
          args: {
            args: [
              "-y",
              "-i",
              "my clip.mp4",
              "-vf",
              "scale=1280:720",
              "out.mp4",
            ],
          },
        },
        registry.get("ffmpeg_render"),
      ),
    ).toBe("$ ffmpeg -y -i 'my clip.mp4' -vf scale=1280:720 out.mp4");

    expect(
      formatToolCommandSummary(
        {
          id: "3",
          name: "probe_media",
          args: { path: "clips/intro 01.mp4" },
        },
        registry.get("probe_media"),
      ),
    ).toBe("$ ffprobe 'clips/intro 01.mp4'");

    expect(
      formatToolCommandSummary(
        {
          id: "4",
          name: "get_configured_models",
          args: { category: "video" },
        },
        registry.get("get_configured_models"),
      ),
    ).toBe("Inspecting configured models (video)");

    expect(
      formatToolCommandSummary(
        {
          id: "5",
          name: "generate_media",
          args: {
            kind: "image",
            model: "google/gemini-nano-banana-3",
            outputPath: "assets/cat.png",
          },
        },
        registry.get("generate_media"),
      ),
    ).toBe("Generating [image] google/gemini-nano-banana-3 -> assets/cat.png");
  });
});
