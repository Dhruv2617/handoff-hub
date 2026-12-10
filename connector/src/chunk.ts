// Long text is never cut: the sender splits it into parts that each fit the
// relay's per-message limit, and the receiving connector joins them back into
// one message before showing it.
export const MAX_PART_CHARS = 30000;

const MARKER_RE = /^\[hh-part ([A-Za-z0-9]{10,40}) (\d{1,4})\/(\d{1,4})\]\n/;

export function partMarker(groupId: string, index: number, total: number): string {
  return `[hh-part ${groupId} ${index}/${total}]\n`;
}

export function parsePart(text: string): { groupId: string; index: number; total: number; body: string } | null {
  const m = MARKER_RE.exec(text);
  if (!m) return null;
  const index = Number(m[2]);
  const total = Number(m[3]);
  if (index < 1 || total < 2 || index > total) return null;
  return { groupId: m[1]!, index, total, body: text.slice(m[0].length) };
}

function cutPoint(text: string, limit: number): number {
  const window = text.slice(0, limit);
  for (const sep of ['\n\n', '\n', ' ']) {
    const at = window.lastIndexOf(sep);
    if (at > limit * 0.5) return at + sep.length;
  }
  const code = text.charCodeAt(limit - 1);
  // Do not split a surrogate pair.
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/** Splits text into pieces of at most `limit` chars, preferring paragraph, line, then word boundaries. */
export function splitText(text: string, limit: number = MAX_PART_CHARS): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const at = cutPoint(rest, limit);
    parts.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}
