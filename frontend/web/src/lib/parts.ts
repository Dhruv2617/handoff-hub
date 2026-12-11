import type { Message } from './types';

// Long messages travel as parts whose text starts with "[hh-part <group> i/n]\n"
// (see connector/src/chunk.ts). Show each group as ONE item: the part carrying
// the real type (part 1, or the last part for a 'done'), all bodies joined in
// order, newest seq. Input and output are newest-first.
const PART_RE = /^\[hh-part ([A-Za-z0-9]{10,40}) (\d{1,4})\/(\d{1,4})\]\n/;

export type JoinedMessage = Message & { partsMissing?: number; partsTotal?: number };

export function joinParts(messages: Message[]): JoinedMessage[] {
  type Group = { total: number; parts: Map<number, string>; msgs: Message[]; slot: number };
  const groups = new Map<string, Group>();
  const out: (JoinedMessage | null)[] = [];

  for (const m of messages) {
    const hit = PART_RE.exec(m.text ?? '');
    if (!hit) {
      out.push(m);
      continue;
    }
    const key = `${m.from_peer}:${hit[1]}`;
    let g = groups.get(key);
    if (!g) {
      g = { total: Number(hit[3]), parts: new Map(), msgs: [], slot: out.length };
      groups.set(key, g);
      out.push(null);
    }
    g.parts.set(Number(hit[2]), (m.text ?? '').slice(hit[0].length));
    g.msgs.push(m);
  }

  for (const g of groups.values()) {
    const carrier = g.msgs.find((m) => m.type !== 'update') ?? g.msgs[g.msgs.length - 1]!;
    let text = '';
    let missing = 0;
    for (let i = 1; i <= g.total; i++) {
      const body = g.parts.get(i);
      if (body === undefined) missing++;
      else text += body;
    }
    out[g.slot] = {
      ...carrier,
      text,
      seq: Math.max(...g.msgs.map((m) => m.seq)),
      partsTotal: g.total,
      partsMissing: missing || undefined,
    };
  }
  return out.filter((m): m is JoinedMessage => m !== null);
}
