import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { LISTEN_INFO, typeStyle } from '../lib/format';
import type { Listening, Peer, StreamMessageEvent } from '../lib/types';
import { Avatar, ListenBadge } from './ui';

export type MembersHandle = { fly: (e: StreamMessageEvent) => void };

type Flight = { key: number; x1: number; y1: number; x2: number; y2: number; color: string };

let flightSeq = 0;

/** The room's members as cards. Each new message flies as a glowing dot from
 * the sender's card to each recipient's card. */
export function Members({
  peers,
  listening,
  meId,
  ref,
}: {
  peers: Peer[];
  listening: Record<string, Listening>;
  meId?: string;
  ref?: Ref<MembersHandle>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  const [flights, setFlights] = useState<Flight[]>([]);
  const [hit, setHit] = useState<Record<string, number>>({});

  const center = (id: string) => {
    const el = cards.current.get(id);
    const root = box.current;
    if (!el || !root) return null;
    const a = el.getBoundingClientRect();
    const b = root.getBoundingClientRect();
    return { x: a.left - b.left + 30, y: a.top - b.top + a.height / 2 };
  };

  const fly = useCallback(
    (e: StreamMessageEvent) => {
      const from = center(e.from_peer);
      if (!from) return;
      const targets = e.to_peer === '*' ? peers.map((p) => p.id).filter((id) => id !== e.from_peer) : [e.to_peer];
      const color = typeStyle(e.type).glow;
      const add: Flight[] = [];
      for (const t of targets) {
        const to = center(t);
        if (to) add.push({ key: ++flightSeq, x1: from.x, y1: from.y, x2: to.x, y2: to.y, color });
      }
      if (add.length) setFlights((f) => [...f, ...add]);
      setTimeout(() => {
        const now = Date.now();
        setHit((h) => ({ ...h, ...Object.fromEntries(targets.map((t) => [t, now])) }));
      }, 650);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [peers],
  );

  useImperativeHandle(ref, () => ({ fly }), [fly]);

  return (
    <div ref={box} className="relative">
      <ul className="grid gap-2.5">
        <AnimatePresence initial={false}>
          {peers.map((p) => {
            const via = listening[p.id] ?? null;
            const on = via !== null;
            const me = p.id === meId;
            return (
              <motion.li
                key={p.id}
                layout
                initial={{ opacity: 0, x: -12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -12, transition: { duration: 0.2 } }}
                ref={(el: HTMLLIElement | null) => {
                  if (el) cards.current.set(p.id, el);
                  else cards.current.delete(p.id);
                }}
                className={`relative flex min-w-0 items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors ${
                  me ? 'border-violet-400/25 bg-violet-500/[0.06]' : 'border-white/[0.06] bg-white/[0.02]'
                }`}
              >
                <AnimatePresence>
                  {hit[p.id] && (
                    <motion.span
                      key={hit[p.id]}
                      className="pointer-events-none absolute inset-0 rounded-xl ring-2 ring-cyan-300/60"
                      initial={{ opacity: 1, scale: 1 }}
                      animate={{ opacity: 0, scale: 1.04 }}
                      transition={{ duration: 0.9 }}
                    />
                  )}
                </AnimatePresence>
                <Avatar id={p.id} name={p.name} online={on} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium text-zinc-100">{p.name}</span>
                    {me && (
                      <span className="rounded-md bg-violet-500/20 px-1.5 py-px text-[10px] font-semibold tracking-wide text-violet-200">
                        YOU
                      </span>
                    )}
                  </div>
                  <div className="truncate text-xs text-zinc-500">{p.role || 'member'}</div>
                  <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <ListenBadge via={via} />
                    <span className="text-[11px] leading-snug text-zinc-500">{LISTEN_INFO[via ?? 'none'].hint}</span>
                  </div>
                </div>
                <span
                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider ring-1 ring-inset ${
                    p.mode === 'auto'
                      ? 'bg-cyan-500/10 text-cyan-300 ring-cyan-400/25'
                      : 'bg-white/5 text-zinc-400 ring-white/10'
                  }`}
                  title={p.mode === 'auto' ? 'Acts on handoffs straight away' : 'Asks before acting on a handoff'}
                >
                  {p.mode}
                </span>
              </motion.li>
            );
          })}
        </AnimatePresence>
      </ul>

      <div className="pointer-events-none absolute inset-0 overflow-visible">
        <AnimatePresence>
          {flights.map((f) => (
            <motion.span
              key={f.key}
              className="absolute top-0 left-0 size-3 rounded-full"
              style={{ background: f.color, boxShadow: `0 0 18px 4px ${f.color}` }}
              initial={{ x: f.x1 - 6, y: f.y1 - 6, scale: 0.3, opacity: 0 }}
              animate={{
                x: [f.x1 - 6, f.x1 + 70, f.x2 - 6],
                y: [f.y1 - 6, (f.y1 + f.y2) / 2 - 6, f.y2 - 6],
                scale: [0.3, 1.2, 0.6],
                opacity: [0, 1, 0.9],
              }}
              exit={{ opacity: 0, scale: 2, transition: { duration: 0.3 } }}
              transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
              onAnimationComplete={() => setFlights((all) => all.filter((x) => x.key !== f.key))}
            />
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}
