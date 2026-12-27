import { describe, expect, it, vi } from "vitest";
import type { PipelineRenderingContext } from "../../../packages/image-pipeline/src/runtime/platform";
import { calcVerticalFromColumns, type VColumn } from "../../../packages/image-pipeline/src/pipeline/typeset/verticalFit";
import { computeFullVerticalTypeset } from "../../../packages/image-pipeline/src/pipeline/typeset/verticalLayout";

const cell = 20;

function measureContext(): PipelineRenderingContext {
  return {
    font: "20px sans-serif",
    measureText() { return { width: cell }; },
  } as unknown as PipelineRenderingContext;
}

function readColumns(columns: VColumn[]): string[] {
  return columns.map(({ glyphs }) => glyphs.map(({ sourceText }) => sourceText).join(""));
}

function fill(parts: [string, string], cells: number, manual = false, firstCells = cells) {
  const result = calcVerticalFromColumns(
    measureContext(), parts, ["model", manual ? "model" : "split"],
    cells * cell, cell, cell, 1, (index) => (index === 0 ? firstCells : cells) * cell,
  );
  const lines = readColumns(result.columns);
  expect(lines.join("")).toBe(parts.join(""));
  expect(result.columnBreakReasons).toHaveLength(lines.length);
  expect(result.columnSegmentIds).toHaveLength(lines.length);
  expect(result.columnSegmentSources).toHaveLength(lines.length);
  for (const [index, column] of result.columns.entries()) {
    expect(column.height).toBe(column.glyphs.reduce((sum, glyph) => sum + glyph.advanceY, 0));
    expect(column.height).toBeLessThanOrEqual((index === 0 ? firstCells : cells) * cell);
  }
  return lines;
}

function typeset(translatedText: string, sourceCells: number, height: number) {
  const result = computeFullVerticalTypeset({
    region: {
      id: "two-columns",
      box: { x: 0, y: 0, width: 70, height },
      direction: "v",
      fontSize: cell,
      originalLineCount: 2,
      sourceText: ["日", "月"].map(ch => ch.repeat(sourceCells)).join("\n"),
      translatedText,
    },
    fontFamily: "sans-serif",
    measureCtx: measureContext(),
  });
  const lines = readColumns(result.columns);
  expect(lines.join("")).toBe(translatedText.replace(/\n/g, ""));
  expect(result.columns.every(column => column.height <= result.verticalContentHeight + 0.5)).toBe(true);
  return lines;
}

describe("vertical backfill at an automatic two-column break", () => {
  it("keeps a two-character word together through preferred splitting and final fitting", () => {
    const lines = typeset("别着急，明天再来。", 5, 100);
    expect(lines).toHaveLength(2);
    expect(lines.some(line => line.includes("明天"))).toBe(true);
  });

  it("uses spare space for a whole word without taking part of the next one", () => {
    const lines = fill(["请问，", "明天学校放假吗？"], 8, false, 6);
    expect(lines[0]).toContain("明天");
    expect(lines[1]).toContain("学校");
  });

  it.each(["。", "？", "！」", "！？", "……”"])("never leaves a closing %s at the head of a column", (ending) => {
    const lines = fill(["请进，", "老师" + ending], 6, false, 5);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("老师" + ending);
  });

  it("does not strand a closing quote after taking the preceding punctuation", () => {
    const lines = fill(["请进，", "老师！”"], 6, false, 6);
    expect(lines[1]).toContain("老师！”");
  });

  it("keeps an opening quote with the quoted text", () => {
    const lines = fill(["请看，", "「明天」"], 5, false, 4);
    expect(lines[1]).toContain("「明天」");
  });

  it("moves a stranded ending back with its word only when the other side has room", () => {
    expect(fill(["明天去学校", "。"], 5)[1]).toContain("学校。");
    expect(fill(["明天去学校", "。"], 2, false, 5)).toEqual(["明天去学", "校。"]);
  });

  it("recognizes a word that straddles the supplied automatic split", () => {
    const lines = fill(["明天去学", "校。"], 4);
    expect(lines.some(line => line.includes("学校"))).toBe(true);
  });

  it("keeps an explicit newline even when the first segment exceeds the source length", () => {
    const text = "明天去学校\n放学见";
    expect(typeset(text, 4, 150)).toEqual(text.split("\n"));
  });

  it("keeps a model boundary after an earlier physical wrap", () => {
    const parts: [string, string] = ["明天去学校", "放学见"];
    expect(fill(parts, 4, true).at(-1)).toBe(parts[1]);
  });

  it("respects the height of each column, including a first column with no free cell", () => {
    const parts: [string, string] = ["请问，", "明天学校放假吗？"];
    expect(fill(parts, 8, false, 3)).toEqual(parts);
    expect(fill(parts, 8, true)).toEqual(parts);
    expect(fill(["请看，", "学校。"], 6)).toEqual(["请看，学校。"]);
  });

  it("keeps an existing safe pause if word segmentation is unavailable", () => {
    const parts: [string, string] = ["请问，", "明天学校放假吗？"];
    vi.stubGlobal("Intl", {});
    try {
      expect(fill(parts, 8, false, 4)).toEqual(parts);
      expect(fill(["明天去学校", "。"], 5)[1]).toMatch(/^[^。]+。$/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks punctuation even outside the short-word path", () => {
    const long = fill(["甲".repeat(40), "乙".repeat(39) + "。"], 79);
    expect(long[1]).toMatch(/^乙+。$/u);
    expect(fill(["A组，", "明天。"], 5)[1]).toMatch(/^[^。]+。$/u);
    expect(fill(["あい", "うえお"], 3)).toEqual(["あいう", "えお"]);
  });

  describe.each([64, 65, 117])("%i glyphs including the terminal stop", (length) => {
    const cells = length - 1;
    const parts: [string, string] = ["甲".repeat(cells), "。"];

    it("pulls a glyph back from a full first column for an automatic break", () => {
      const lines = fill(parts, cells);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/^甲+。$/u);
    });

    it("respects the second column when only two cells are available", () => {
      expect(fill(parts, 2, false, cells)[1]).toBe("甲。");
    });

    it("keeps all text if a second glyph cannot fit, or the break was explicit", () => {
      expect(fill(parts, 1, false, cells)).toEqual(parts);
      expect(typeset(parts.join("\n"), cells, cells * cell)).toEqual(parts);
    });
  });

  it("keeps adjacent punctuation together when undoing an automatic break", () => {
    const parts: [string, string] = ["甲".repeat(100) + "！", "」"];
    expect(fill(parts, 3, false, 101)[1]).toBe("甲！」");
    expect(fill(parts, 2, false, 101)).toEqual(parts);
  });

  it("preserves mixed runs, surrogate pairs and the full tail on long input", () => {
    const parts: [string, string] = ["𠀀在这里，", "明日出发".repeat(625) + "ABC12！？"];
    const original = Intl.Segmenter.prototype.segment;
    const wordInputs: string[] = [];
    const probe = vi.spyOn(Intl.Segmenter.prototype, "segment").mockImplementation(function (
      this: Intl.Segmenter, input: string,
    ) {
      if (this.resolvedOptions().granularity === "word") wordInputs.push(input);
      return original.call(this, input);
    });
    try {
      fill(parts, 64);
      fill(["停，", "明日出发".repeat(625)], 3000, false, 2000);
      fill(["甲".repeat(2500), "。"], 2500);
      expect(wordInputs).toEqual([]);
    } finally {
      probe.mockRestore();
    }
  });
});
