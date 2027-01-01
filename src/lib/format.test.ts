import { describe, expect, it } from "vitest";
import { displayModelName, fmtBytes, fmtEta, fmtNum } from "./format";

describe("fmtBytes", () => {
  it("零与空值返回 0 B", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(null)).toBe("0 B");
    expect(fmtBytes(undefined)).toBe("0 B");
  });
  it("按 GiB / MiB / KiB 档位格式化", () => {
    expect(fmtBytes(1024 * 1024 * 1024 * 2.5)).toBe("2.50 GiB");
    expect(fmtBytes(1024 * 1024 * 512)).toBe("512.0 MiB");
    expect(fmtBytes(1024 * 100)).toBe("100 KiB");
  });
});

describe("fmtNum", () => {
  it("千分位与空值占位", () => {
    expect(fmtNum(131072)).toBe("131,072");
    expect(fmtNum(null)).toBe("—");
    expect(fmtNum(Number.NaN)).toBe("—");
  });
});

describe("displayModelName", () => {
  it("去掉目录与扩展名", () => {
    expect(displayModelName("/models/qwen3-27b-iq4r-v4.rad")).toBe("qwen3-27b-iq4r-v4");
    expect(displayModelName("model-00001-of-00002.gguf")).toBe("model");
    expect(displayModelName("")).toBe("");
    expect(displayModelName(undefined)).toBe("");
  });
});

describe("fmtEta", () => {
  it("秒与分钟格式化", () => {
    expect(fmtEta(45)).toBe("45s");
    expect(fmtEta(125)).toBe("2m05s");
    expect(fmtEta(0)).toBe("—");
    expect(fmtEta(null)).toBe("—");
  });
});