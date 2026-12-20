import { describe, expect, it } from "vitest";

import { parseComputeCap } from "./nvidia";

describe("parseComputeCap", () => {
  it("reads nvidia-smi's compute_cap", () => {
    expect(parseComputeCap("8.6\n")).toBe(8.6);
    expect(parseComputeCap("12.0\n8.9\n")).toBe(12);
  });
  it("gives null for anything else", () => {
    expect(parseComputeCap("[N/A]\n")).toBeNull();
    expect(parseComputeCap("")).toBeNull();
  });
});
