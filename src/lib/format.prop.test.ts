import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  fmtBytes,
  fmtEta,
  displayModelName,
  parseCardList,
  formatCardList,
  buildCtxQuickValues,
} from "./format";

// 属性：fmtBytes 输出可按档位还原，且永不出现 "1024.0 MiB" 这类越界舍入。
describe("fmtBytes 属性", () => {
  it("输出档位与数值自洽", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 64 * 1024 ** 3 }), (b) => {
        const out = fmtBytes(b);
        const m = out.match(/^([\d.]+) (GiB|MiB|KiB)$/);
        expect(m).not.toBeNull();
        const unit = m![2];
        const v = Number(m![1]);
        const back =
          unit === "GiB" ? v * 1024 ** 3 : unit === "MiB" ? v * 1024 ** 2 : v * 1024;
        // 相对误差不超过展示精度的舍入量（<1KiB 时整数 KiB 舍入误差可达 100%，只验档位）
        if (b >= 1024) expect(Math.abs(back - b) / b).toBeLessThan(0.02);
        if (unit === "MiB") expect(v).toBeLessThan(1024);
        if (unit === "KiB") expect(v).toBeLessThan(1024);
      }),
    );
  });
});

describe("fmtEta 属性", () => {
  it("永不出现 60s / 60m 进位错误", () => {
    fc.assert(
      fc.property(fc.double({ min: 1, max: 100000, noNaN: true }), (s) => {
        const out = fmtEta(s);
        expect(out).not.toMatch(/60s/);
        expect(out).not.toMatch(/60m/);
        expect(out).toMatch(/^(\d+)s$|^(\d+)m(\d\d)s$|^(\d+)h(\d\d)m$/);
      }),
    );
  });
});

describe("displayModelName 属性", () => {
  it("幂等且不含路径分隔符与扩展名", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-zA-Z0-9_-]{1,20}(\.rad|\.gguf)?$/),
        (name) => {
          const once = displayModelName(name);
          expect(displayModelName(once)).toBe(once);
          expect(once).not.toContain("/");
          expect(once).not.toContain("\\");
          expect(once).not.toMatch(/\.(rad|gguf)$/i);
        },
      ),
    );
  });
});

describe("parseCardList / formatCardList 往返", () => {
  it("formatCardList∘parseCardList 为排序去重非负整数规范形", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 16 }), { minLength: 0, maxLength: 8 }),
        (nums) => {
          const back = parseCardList(formatCardList(nums));
          expect(back).toEqual([...new Set(nums)].sort((a, b) => a - b));
        },
      ),
    );
  });
  it("parseCardList 只接受十进制整数", () => {
    expect(parseCardList("[0x10, 1e2, 3, , 4]")).toEqual([3, 4]);
    expect(parseCardList("all")).toEqual([]);
  });
});

describe("buildCtxQuickValues 属性", () => {
  it("所有档位不超上限", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 262144 }),
        fc.integer({ min: 1, max: 262144 }),
        (train, cap) => {
          const limit = Math.min(train, cap);
          const vals = buildCtxQuickValues(train, cap);
          expect(vals.every((v) => v.value <= limit)).toBe(true);
          expect(vals.length).toBeLessThanOrEqual(3);
          expect(vals).toEqual([...vals].sort((a, b) => a.value - b.value));
        },
      ),
    );
  });
});