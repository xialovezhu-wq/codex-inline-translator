import { describe, expect, it } from 'vitest';
import { matchRegionsToBubbles } from '../../packages/image-pipeline/src/pipeline/bubbleDetect';
import { mergeHorizontalBubbleLines } from '../../packages/image-pipeline/src/pipeline/mergeBubbleLines';
import { mergeTextLines } from '../../packages/image-pipeline/src/pipeline/textlineMerge';
import type { TextRegion } from '../../packages/image-pipeline/src/types';

function line(text: string, x: number, y: number, width = 80, height = 20): TextRegion {
  return { id: text, sourceText: text, translatedText: '', direction: 'h', box: { x, y, width, height } };
}

function matchInOneBubble(regions: TextRegion[]) {
  const box = { x: 0, y: 0, width: 360, height: 360 };
  const mask = { ...box, data: new Uint8Array(box.width * box.height).fill(1) };
  expect(matchRegionsToBubbles(regions, [{ box, score: 1, mask }]).unmatchedRegionIds).toEqual([]);
  return mergeHorizontalBubbleLines(regions);
}

describe('horizontal dialogue in mixed bubbles', () => {
  it.each(['vab', 'vba', 'avb', 'bva', 'abv', 'bav'])('keeps every line once in input order %s', order => {
    const column: TextRegion = { ...line('縦', 136, 12, 18, 72), direction: 'v' };
    const short = line('아!', 48, 10, 20);
    const response = line('기다려요', 10, 48, 100);
    const byKey: Record<string, TextRegion> = { v: column, a: short, b: response };
    const result = matchInOneBubble(Array.from(order, key => byKey[key]));

    const dialogue = [short.sourceText, response.sourceText].join('\n');
    expect(result.map(r => r.sourceText)).toEqual(order.startsWith('v')
      ? [column.sourceText, dialogue] : [dialogue, column.sourceText]);
    expect(result.find(r => r.direction === 'v')).toBe(column);
    const merged = result.find(r => r.direction === 'h')!;
    expect(merged.id).toBe(short.id);
    expect(merged.bubbleMask).toBe(short.bubbleMask);
    expect(merged.box).toEqual({ x: 10, y: 10, width: 100, height: 58 });
    expect(merged.originalLineCount).toBe(2);
    expect(merged.sourceLineGeometries?.map(g => g.box)).toEqual([short.box, response.box]);
  });

  it('keeps unmatched lines and independent masks with equal bounds separate', () => {
    const a = line('first', 20, 10);
    const b = line('other', 20, 40);
    const c = line('unmatched', 20, 30);
    matchInOneBubble([a]);
    matchInOneBubble([b]);
    const result = mergeHorizontalBubbleLines([b, c, a]);
    expect(result.map(r => r.sourceText)).toEqual([b.sourceText, c.sourceText, a.sourceText]);
    expect(result[0]).toBe(b);
    expect(result[1]).toBe(c);
    expect(result[2]).toBe(a);
  });

  it('preserves all source geometries when joining a short line to a pre-merged reply', () => {
    const lines = [line('아!', 48, 10, 20), line('기다려요', 10, 54, 100), line('제발', 10, 76, 100)];
    const blocks = mergeTextLines(lines, 360, 360);
    expect(blocks.map(r => r.sourceText)).toEqual(['아!', '기다려요\n제발']);
    const original = blocks.flatMap(r => r.sourceLineGeometries!);
    const result = matchInOneBubble([...blocks].reverse());
    expect(result.map(r => r.sourceText)).toEqual([lines.map(r => r.sourceText).join('\n')]);
    expect(result[0].sourceLineGeometries).toEqual(original);
    expect(result[0].originalLineCount).toBe(lines.length);
  });

  it('lets vertical columns pass through both merge stages and keeps horizontal ties left to right', () => {
    const columns: TextRegion[] = [12, 300].map(x => ({ ...line('column-' + x, x, 12, 18, 90), direction: 'v' }));
    const left = line('left', 80, 40, 50);
    const right = line('right', 156, 40, 50);
    const blocks = mergeTextLines([columns[0], right, columns[1], left], 360, 360);
    expect(blocks.map(r => r.sourceText)).toEqual(['column-12', 'right', 'column-300', 'left']);
    const result = matchInOneBubble(blocks);
    expect(result.map(r => r.sourceText)).toEqual(['column-12', 'left\nright', 'column-300']);
    expect(result[0]).toBe(blocks[0]);
    expect(result[2]).toBe(blocks[2]);
  });
});

describe('separate dialogue in one detected bubble', () => {
  it('retains distant replies after text-line merging and bubble matching', () => {
    const lines = [line('Wait!', 10, 12), line('Why?', 10, 250)];
    const blocks = mergeTextLines(lines, 360, 360);
    expect(blocks.map(r => r.sourceText)).toEqual(lines.map(r => r.sourceText));
    const result = matchInOneBubble(blocks);
    expect(result.map(r => r.sourceText)).toEqual(lines.map(r => r.sourceText));
    expect(result[0]).toBe(blocks[0]);
    expect(result[1]).toBe(blocks[1]);
  });

  it.each([10, 20, 40])('uses the edge gap at line height %i, including its boundary', height => {
    const a = line('top', 12, 8, 80, height);
    const bottom = a.box.y + height;
    const b = line('bottom', 12, bottom + 2 * height, 80, height);
    expect(matchInOneBubble([b, a]).map(r => r.sourceText)).toEqual(['top\nbottom']);
    const further = line('further', 12, b.box.y + 1, 80, height);
    expect(matchInOneBubble([a, further]).map(r => r.sourceText)).toEqual(['top', 'further']);
  });

  it('keeps side-by-side conversations apart even with interleaved rows and a vertical column', () => {
    const a = line('left', 12, 10);
    const b = line('left reply', 12, 46);
    const c = line('right', 228, 12);
    const d = line('right reply', 228, 48);
    const v: TextRegion = { ...line('縦', 152, 12, 20, 68), direction: 'v' };
    const result = matchInOneBubble([d, v, b, a, c]);
    expect(result.map(r => r.sourceText)).toEqual(['right\nright reply', '縦', 'left\nleft reply']);
    expect(result[0].sourceLineGeometries?.map(g => g.box)).toEqual([c.box, d.box]);
    expect(result[1]).toBe(v);
    expect(result[2].sourceLineGeometries?.map(g => g.box)).toEqual([a.box, b.box]);
  });

  it('follows a continuous run of lines without extending it across a blank band', () => {
    const run = [line('one', 12, 10), line('two', 12, 56), line('three', 12, 102)];
    const other = line('independent', 12, 196);
    const result = matchInOneBubble([run[2], other, run[0], run[1]]);
    expect(result.map(r => r.sourceText)).toEqual(['one\ntwo\nthree', other.sourceText]);
    expect(result[0].originalLineCount).toBe(run.length);
    expect(result[1]).toBe(other);
  });

  it('measures spacing per line when both source blocks already contain several rows', () => {
    const rows = [10, 32, 54, 132, 154, 176].map(y => line('row-' + y, 20, y, 100));
    const blocks = mergeTextLines(rows, 360, 360);
    expect(blocks.map(r => r.originalLineCount)).toEqual([3, 3]);
    const result = matchInOneBubble(blocks);
    expect(result.map(r => r.sourceText)).toEqual(blocks.map(r => r.sourceText));
    expect(result[0].sourceLineGeometries).toEqual(blocks[0].sourceLineGeometries);
    expect(result[1].sourceLineGeometries).toEqual(blocks[1].sourceLineGeometries);
  });
});
