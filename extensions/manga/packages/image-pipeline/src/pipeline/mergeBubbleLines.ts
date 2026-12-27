import type { BubbleMask, Rect, TextRegion } from '../types';
import { UnionFind } from './utils';

function lineHeight(region: TextRegion): number {
  const lines = region.sourceLineGeometries;
  if (lines?.length) return lines.reduce((sum, line) => sum + line.height, 0) / lines.length;
  return region.box.height / (region.originalLineCount || 1);
}

function boxGap(a: Rect, b: Rect): number {
  const dx = Math.max(0, a.x - b.x - b.width, b.x - a.x - a.width);
  const dy = Math.max(0, a.y - b.y - b.height, b.y - a.y - a.height);
  return Math.hypot(dx, dy);
}

/** Keep a short Korean interjection with the following line, but allow
 * multiple distant conversations inside a single detected bubble. */
export function mergeHorizontalBubbleLines(regions: TextRegion[]): TextRegion[] {
  const connected = new UnionFind(regions.length);
  const byMask = new Map<BubbleMask, number[]>();
  const heights = regions.map(lineHeight);
  for (const [i, region] of regions.entries()) {
    if (!region.bubbleMask || region.direction === 'v') continue;
    const siblings = byMask.get(region.bubbleMask) ?? [];
    for (const j of siblings) {
      // Use the text-line merger's two-character gap limit, measured in
      // individual line heights even when a region already spans several rows.
      const maxGap = 2 * Math.min(heights[i], heights[j]);
      if (boxGap(region.box, regions[j].box) <= maxGap) connected.union(i, j);
    }
    siblings.push(i);
    byMask.set(region.bubbleMask, siblings);
  }

  // Emit each component at its first input position. Only its internal
  // reading order is spatial, so unrelated columns keep their positions.
  const groups = new Map<number, TextRegion[]>();
  for (const [i, region] of regions.entries()) {
    const root = connected.find(i);
    const group = groups.get(root) ?? [];
    group.push(region);
    groups.set(root, group);
  }
  return Array.from(groups.values(), mergeDialogue);
}

function mergeDialogue(group: TextRegion[]): TextRegion {
  if (group.length === 1) return group[0];
  const ordered = group.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const x = Math.min(...ordered.map(r => r.box.x));
  const y = Math.min(...ordered.map(r => r.box.y));
  const right = Math.max(...ordered.map(r => r.box.x + r.box.width));
  const bottom = Math.max(...ordered.map(r => r.box.y + r.box.height));
  return {
    ...ordered[0],
    box: { x, y, width: right - x, height: bottom - y },
    quad: [{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }],
    sourceText: ordered.map(r => r.sourceText).join('\n'),
    translatedText: '',
    direction: 'h',
    originalLineCount: ordered.reduce((n, r) => n + (r.originalLineCount || 1), 0),
    sourceLineGeometries: ordered.flatMap(r => r.sourceLineGeometries || [{
      text: r.sourceText, box: { ...r.box }, quad: r.quad, direction: r.direction || 'h',
      centerX: r.box.x + r.box.width / 2, centerY: r.box.y + r.box.height / 2,
      width: r.box.width, height: r.box.height,
    }]),
  };
}
