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
