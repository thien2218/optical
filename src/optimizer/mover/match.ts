interface Span {
  start: number;
  end: number;
}

function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
}

function view(content: string, fuzzy: boolean) {
  let text = "";
  const spans: Span[] = [];
  const lines = content.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  let offset = 0;

  for (const line of lines) {
    const ending = line.match(/\r\n$|[\r\n]$/)?.[0] ?? "";
    const body = line.slice(0, line.length - ending.length);
    const kept = fuzzy ? body.trimEnd() : body;
    let position = offset;

    for (const character of kept) {
      const normalized = fuzzy ? normalize(character) : character;
      text += normalized;
      for (let index = 0; index < normalized.length; index++) {
        spans.push({ start: position, end: position + character.length });
      }
      position += character.length;
    }

    if (ending) {
      text += "\n";
      spans.push({ start: offset + body.length, end: offset + line.length });
    }

    offset += line.length;
  }

  return { text, spans };
}

function findMatches(content: string, anchor: string, label: string): Span[][] {
  if (!anchor) throw new Error(`${label} must not be empty`);
  const matches: Span[][] = [];

  for (const fuzzy of [false, true]) {
    const base = view(content, fuzzy);
    const needle = view(anchor, fuzzy).text;
    if (!needle) continue;

    const found: Span[] = [];
    let index = base.text.indexOf(needle);
    while (index !== -1) {
      found.push({
        start: base.spans[index]!.start,
        end: base.spans[index + needle.length - 1]!.end,
      });
      index = base.text.indexOf(needle, index + 1);
    }
    matches.push(found);
  }

  return matches;
}

export function findAnchor(content: string, anchor: string, label: string): Span {
  const matches = findMatches(content, anchor, label);
  if (matches.some((found) => found.length > 1)) {
    throw new Error(`More than one occurrence of ${label} found; extend until match is unique`);
  }

  const candidates = matches.flat();
  if (candidates.length) {
    return candidates.reduce((earliest, match) =>
      match.start < earliest.start ? match : earliest,
    );
  }

  throw new Error(`No occurrence of ${label} found`);
}

export function findRange(
  content: string,
  start: string,
  end: string | undefined,
  label: string,
): Span {
  const slabel = `${label}.startText`;
  if (end === undefined) return findAnchor(content, start, slabel);
  const elabel = `${label}.endText`;
  const smatches = findMatches(content, start, slabel);
  const ematches = findMatches(content, end, elabel);
  const starts = smatches.flat();
  const ends = ematches.flat();
  const order = (left: Span, right: Span) => left.start - right.start;

  if (!starts.length) throw new Error(`No occurrence of ${slabel} found`);
  if (!ends.length) throw new Error(`No occurrence of ${elabel} found`);
  if (smatches.some((found) => found.length > 1) && ematches.some((found) => found.length > 1)) {
    throw new Error(
      `Neither ${slabel} nor ${elabel} is unique; extend either until match is unique`,
    );
  }

  if (smatches.every((found) => found.length <= 1)) {
    const sspan = starts[0]!;
    const espan = ends.filter((span) => span.start >= sspan.end).sort(order)[0];
    if (!espan) throw new Error(`No occurrence of ${elabel} found after ${slabel}`);
    return { start: sspan.start, end: espan.end };
  }

  const espan = ends[0]!;
  const sspan = starts
    .filter((span) => span.end <= espan.start)
    .sort(order)
    .at(-1);
  if (!sspan) throw new Error(`No occurrence of ${slabel} found before ${elabel}`);
  return { start: sspan.start, end: espan.end };
}
