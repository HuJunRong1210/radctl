import { describe, expect, it } from "vitest";
import { applyForm, extractForm, yamlEqual } from "./radyaml";

const SAMPLE = `
server:
  host: 127.0.0.1
  port: 8000
models:
  main:
    model: /models/qwen3-27b.rad
    max-model-len: 65536
`;

describe("extractForm", () => {
  it("解析出 server 与 models 字段", () => {
    const { form, errors } = extractForm(SAMPLE);
    expect(errors).toEqual([]);
    expect(form?.server["host"]).toBe("127.0.0.1");
    expect(form?.server["port"]).toBe("8000");
    expect(form?.models[0].name).toBe("main");
    expect(form?.models[0].fields["model"]).toBe("/models/qwen3-27b.rad");
  });
  it("非法 YAML 返回 errors", () => {
    const { form, errors } = extractForm("server: [未闭合");
    expect(form).toBeUndefined();
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("yamlEqual", () => {
  it("仅排版差异视为相等", () => {
    expect(yamlEqual("a: [1, 2]\n", "a: [ 1, 2 ]\n")).toBe(true);
    expect(yamlEqual("a: 1\n", "a: 2\n")).toBe(false);
  });
});

describe("applyForm", () => {
  it("回填表单后仍是合法 YAML 且保留原值", () => {
    const ex = extractForm(SAMPLE);
    const r = applyForm(SAMPLE, ex.form!, ex.form!);
    expect(r.errors).toEqual([]);
    expect(r.yaml).toContain("qwen3-27b.rad");
  });
});