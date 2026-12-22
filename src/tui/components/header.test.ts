import { describe, expect, it } from "bun:test";
import { formatModelLabel } from "./header.ts";

describe("formatModelLabel", () => {
  it("adds !CTX only when the context window is unknown", () => {
    expect(formatModelLabel({ name: "ping:m" })).toBe("ping:m !CTX");
    expect(formatModelLabel({ name: "ping:m", contextWindow: 16_384 })).toBe(
      "ping:m",
    );
  });
});
