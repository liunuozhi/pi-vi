export type CharMotion = "f" | "F" | "t" | "T";

const enum CharType {
  Space = 0,
  Keyword = 1,
  Other = 2,
}

function charType(c: string | undefined): CharType {
  if (!c || /\s/.test(c)) return CharType.Space;
  if (/\w/.test(c)) return CharType.Keyword;
  return CharType.Other;
}

/**
 * Next/previous word boundary (vim `w` / `b`) over the whole buffer text,
 * crossing line boundaries. Returns the new absolute index.
 */
export function findWordMotionTarget(
  text: string,
  pos: number,
  direction: "forward" | "backward",
): number {
  const len = text.length;
  if (len === 0) return 0;
  let i = Math.max(0, Math.min(pos, len));

  if (direction === "forward") {
    if (i >= len) return len;
    const startType = charType(text[i]);
    if (startType !== CharType.Space) {
      while (i < len && charType(text[i]) === startType) i++;
    }
    while (i < len && charType(text[i]) === CharType.Space) i++;
    return i;
  }

  if (i > 0) i--;
  while (i > 0 && charType(text[i]) === CharType.Space) i--;
  const t = charType(text[i]);
  while (i > 0 && charType(text[i - 1]) === t) i--;
  return i;
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function lineGraphemes(line: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  if (GRAPHEME_SEGMENTER) {
    for (const part of GRAPHEME_SEGMENTER.segment(line)) {
      out.push({ start: part.index, end: part.index + part.segment.length });
    }
    return out;
  }
  let start = 0;
  for (const ch of Array.from(line)) {
    out.push({ start, end: start + ch.length });
    start += ch.length;
  }
  return out;
}

/**
 * Single-line `f`/`F`/`t`/`T` target column. Returns null if `target`
 * is not found from `col` in the requested direction.
 */
export function findCharMotionTarget(
  line: string,
  col: number,
  motion: CharMotion,
  target: string,
): number | null {
  const isForward = motion === "f" || motion === "t";
  const isTill = motion === "t" || motion === "T";
  const graphemes = lineGraphemes(line);

  let cur = graphemes.findIndex((g) => col < g.end);
  if (cur === -1) cur = graphemes.length;

  if (isForward) {
    for (let j = cur + 1; j < graphemes.length; j++) {
      const g = graphemes[j]!;
      if (line.slice(g.start, g.end) === target) {
        if (!isTill) return g.start;
        const prev = graphemes[j - 1];
        return prev ? prev.start : null;
      }
    }
    return null;
  }

  for (let j = cur - 1; j >= 0; j--) {
    const g = graphemes[j]!;
    if (line.slice(g.start, g.end) === target) {
      if (!isTill) return g.start;
      const next = graphemes[j + 1];
      return next ? next.start : line.length;
    }
  }
  return null;
}
