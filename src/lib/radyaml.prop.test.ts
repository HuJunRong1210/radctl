import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { yamlEqual, extractForm, applyForm } from "./radyaml";

describe("yamlEqual 属性", () => {
  it("自反且对称，键序不影响结果", () => {
    fc.assert(
      fc.property(
        fc.record({ a: fc.integer(), b: fc.integer() }),
        (rec) => {
          const a = `a: ${rec.a}\nb: ${rec.b}\n`;
          const b = `b: ${rec.b}\na: ${rec.a}\n`;
          expect(yamlEqual(a, a)).toBe(true);
          expect(yamlEqual(a, b)).toBe(yamlEqual(b, a));
          expect(yamlEqual(a, b)).toBe(true);
        },
      ),
    );
  });
  it("不同值返回 false", () => {
    expect(yamlEqual("a: 1\n", "a: 2\n")).toBe(false);
  });
});

describe("extractForm / applyForm 往返保全", () => {
  const base = `server:
  host: 127.0.0.1
  port: 8000
models:
  muse:
    model: /tmp/muse.rad
    max-model-len: 131072
    kv-cache-dtype: f16
unknown_key: keep-me
`;

  it("不改动时 yamlEqual 为真且未知键保留", () => {
    const r = extractForm(base);
    expect(r.form).not.toBeNull();
    const out = applyForm(base, r.form!, { ...r.form! });
    expect(out.errors).toEqual([]);
    expect(yamlEqual(out.yaml!, base)).toBe(true);
    expect(out.yaml).toContain("unknown_key: keep-me");
  });

  it("修改单个字段后仅该字段语义变化", () => {
    const r = extractForm(base);
    const next = { ...r.form! };
    next.server = { ...next.server, port: "9000" };
    const out = applyForm(base, r.form!, next);
    expect(out.errors).toEqual([]);
    expect(out.yaml).toContain("port: 9000");
    expect(out.yaml).toContain("host: 127.0.0.1");
    expect(out.yaml).toContain("unknown_key: keep-me");
  });
});