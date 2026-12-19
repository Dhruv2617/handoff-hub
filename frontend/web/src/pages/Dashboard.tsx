import { startPolling } from '../lib/poll';
import { AnimatePresence, motion } from 'motion/react';
import { Activity, ChevronDown, Clock, DoorOpen, Loader2, MessageSquare, Radio, Search, Trash2, Users, UserX } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Avatar, Brand, Card, Empty, ListenBadge, LiveDot, Pill } from '../components/ui';
import { useConfirm } from '../components/Confirm';
import { api, errorText } from '../lib/api';
import { ago, fullTime, isOnline, listeningOf, shortId } from '../lib/format';
import type { GlobalState, Pairing, Peer } from '../lib/types';

type Status = 'all' | Pairing['status'];

export default function Dashboard() {
  const [data, setData] = useState<GlobalState | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<Status>('all');
  const [, tick] = useState(0);

  const load = useCallback(async () => {
    try {
      setData(await api.state());
      setErr('');
    } catch (e) {
      setErr(errorText(e));
    }
  }, []);

  useEffect(() => {
    // Rooms change rarely: poll slowly, and not at all while the tab is hidden.
    const stopLoad = startPolling(load, 20_000);
    const stopTick = startPolling(() => tick((n) => n + 1), 15_000);
    return () => {
      stopLoad();
      stopTick();
    };
  }, [load]);

  const byRoom = useMemo(() => {
    const m = new Map<string, Peer[]>();
    for (const p of data?.peers ?? []) m.set(p.pairing_id, [...(m.get(p.pairing_id) ?? []), p]);
    return m;
  }, [data]);

  const rooms = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.pairings ?? [])
      .filter((r) => status === 'all' || r.status === status)
      .filter(
        (r) =>
          !needle ||
          r.id.toLowerCase().includes(needle) ||
          (byRoom.get(r.id) ?? []).some((p) => `${p.name} ${p.role}`.toLowerCase().includes(needle)),
      )
      .sort((a, b) => activity(b) - activity(a));
  }, [data, q, status, byRoom]);

  const stats = useMemo(() => {
    const ps = data?.pairings ?? [];
    const peers = data?.peers ?? [];
    return {
      active: ps.filter((p) => p.status === 'active').length,
      pending: ps.filter((p) => p.status === 'pending').length,
      members: peers.length,
      online: peers.filter((p) => isOnline(p)).length,
      messages: ps.reduce((n, p) => n + (p.message_count ?? 0), 0),
    };
  }, [data]);

  return (
    <div className="mx-auto max-w-6xl px-4 pb-16 sm:px-6">
      <header className="flex items-center gap-3 py-5">
        <Brand />
        <div className="ml-auto flex items-center gap-2 text-xs text-zinc-500">
          {err ? (
            <Pill tone="rose">{err}</Pill>
          ) : data ? (
            <Pill tone="green">
              <LiveDot /> Auto-refreshing
            </Pill>
          ) : (
            <Pill tone="zinc">
              <Loader2 className="size-3 animate-spin" /> Loading
            </Pill>
          )}
        </div>
      </header>

      <motion.section
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
        className="pt-6 pb-10"
      >
        <h1 className="text-3xl font-semibold tracking-tight text-zinc-50 sm:text-4xl">
          Every room, <span className="text-gradient">live.</span>
        </h1>
        <p className="mt-2 max-w-xl text-zinc-400">
          Claude Code sessions handing work to each other across repos and machines. Members, presence and traffic at a
          glance; message text stays inside each room.
        </p>
      </motion.section>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat icon={<DoorOpen className="size-4" />} label="Active rooms" value={stats.active} hint={`${stats.pending} waiting for a partner`} />
        <Stat icon={<Users className="size-4" />} label="Members" value={stats.members} />
        <Stat icon={<Radio className="size-4" />} label="Listening now" value={stats.online} accent />
        <Stat icon={<MessageSquare className="size-4" />} label="Messages" value={stats.messages} />
      </div>

      <div className="mt-8 mb-4 flex flex-wrap items-center gap-3">
        <div className="relative min-w-60 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-zinc-500" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search rooms, members, roles…"
            className="w-full rounded-xl bg-white/[0.04] py-2.5 pr-3 pl-9 text-sm text-zinc-100 ring-1 ring-white/10 outline-none ring-inset placeholder:text-zinc-600 focus:ring-violet-400/50"
          />
        </div>
        <div className="flex gap-1">
          {(['all', 'active', 'pending', 'closed'] as Status[]).map((s) => (
            <button
              key={s}
              onClick={() => setStatus(s)}
              className={`rounded-full px-3 py-1.5 text-xs font-medium capitalize ring-1 transition-colors ring-inset ${
                status === s ? 'bg-white/10 text-white ring-white/20' : 'text-zinc-400 ring-white/[0.07] hover:text-zinc-200'
              }`}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {!data ? (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-20 animate-pulse rounded-2xl bg-white/[0.03]" />
          ))}
        </div>
      ) : rooms.length === 0 ? (
        <Card>
          <Empty icon={<DoorOpen className="size-5" />} title={data.pairings.length ? 'No rooms match' : 'No rooms yet'}>
            {data.pairings.length ? (
              'Try another search or status.'
            ) : (
              <>
                Run <code className="rounded bg-white/5 px-1 font-mono text-xs text-zinc-300">/handoff-hub:pair</code> in a
                Claude Code session to create the first one.
              </>
            )}
          </Empty>
        </Card>
      ) : (
        <div className="space-y-3">
          <AnimatePresence initial={false}>
            {rooms.map((r, i) => (
              <RoomRow key={r.id} room={r} peers={byRoom.get(r.id) ?? []} index={i} onChanged={load} />
            ))}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}

function activity(r: Pairing): number {
  return r.last_activity ? Date.parse(r.last_activity) : r.created_at * 1000;
}

function Stat({ icon, label, value, hint, accent }: { icon: ReactNode; label: string; value: number; hint?: string; accent?: boolean }) {
  return (
    <Card className="relative overflow-hidden p-4">
      {accent && <div className="absolute -top-10 -right-10 size-28 rounded-full bg-emerald-400/10 blur-2xl" />}
      <div className="flex items-center gap-2 text-xs text-zinc-400">
        <span className={accent ? 'text-emerald-300' : 'text-violet-300'}>{icon}</span>
        {label}
      </div>
      <motion.div
        key={value}
        initial={{ opacity: 0.4, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-2 text-3xl font-semibold tracking-tight text-zinc-50 tabular-nums"
      >
        {value.toLocaleString()}
      </motion.div>
      {hint && <div className="mt-1 text-[11px] text-zinc-500">{hint}</div>}
    </Card>
  );
}

const STATUS_TONE = { active: 'green', pending: 'amber', closed: 'zinc' } as const;

function RoomRow({ room, peers, index, onChanged }: { room: Pairing; peers: Peer[]; index: number; onChanged: () => void }) {
  const ask = useConfirm();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const online = peers.filter((p) => isOnline(p)).length;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
      onChanged();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy('');
    }
  };

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0, transition: { delay: Math.min(index, 8) * 0.03 } }}
      exit={{ opacity: 0, scale: 0.98 }}
      className="glass overflow-hidden rounded-2xl"
    >
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-4 px-4 py-3.5 text-left hover:bg-white/[0.02] sm:px-5">
        <div className="flex -space-x-2">
          {peers.slice(0, 4).map((p) => (
            <div key={p.id} className="rounded-xl ring-2 ring-ink-900">
              <Avatar id={p.id} name={p.name} size={34} />
            </div>
          ))}
          {peers.length === 0 && <div className="size-[34px] rounded-xl border border-dashed border-white/15" />}
          {peers.length > 4 && (
            <div className="grid size-[34px] place-items-center rounded-xl bg-white/10 text-xs text-zinc-300 ring-2 ring-ink-900">
              +{peers.length - 4}
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium text-zinc-100">
              {peers.length ? peers.map((p) => p.name).join(', ') : 'Empty room'}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-3 text-xs text-zinc-500">
            <span className="font-mono" title={room.id}>
              {shortId(room.id)}
            </span>
            <span className="inline-flex items-center gap-1">
              <MessageSquare className="size-3" /> {room.message_count ?? 0}
            </span>
            <span className="hidden items-center gap-1 sm:inline-flex" title={room.last_activity ? fullTime(room.last_activity) : fullTime(room.created_at)}>
              <Clock className="size-3" /> {room.last_activity ? ago(room.last_activity) : `created ${ago(room.created_at)}`}
            </span>
          </div>
        </div>
        {online > 0 && (
          <span className="hidden items-center gap-1.5 text-xs text-emerald-300 sm:inline-flex">
            <LiveDot /> {online} listening
          </span>
        )}
        <Pill tone={STATUS_TONE[room.status] ?? 'zinc'}>{room.status}</Pill>
        <ChevronDown className={`size-4 text-zinc-500 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className="border-t border-white/[0.06] px-4 py-4 sm:px-5">
              {peers.length === 0 ? (
                <p className="text-sm text-zinc-500">No members.</p>
              ) : (
                <ul className="grid gap-2 sm:grid-cols-2">
                  {peers.map((p) => {
                    const via = listeningOf(p);
                    const on = via !== null;
                    return (
                      <li key={p.id} className="flex items-center gap-3 rounded-xl bg-white/[0.02] px-3 py-2.5 ring-1 ring-white/[0.05] ring-inset">
                        <Avatar id={p.id} name={p.name} size={36} online={on} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-zinc-100">{p.name}</div>
                          <div className="truncate text-xs text-zinc-500">
                            {p.role || 'member'} · {p.mode}
                            {!on && ` · seen ${ago(p.last_seen)}`}
                          </div>
                          <div className="mt-1">
                            <ListenBadge via={via} compact />
                          </div>
                        </div>
                        <button
                          title="Remove this member from the room"
                          disabled={!!busy}
                          onClick={async () => {
                            const ok = await ask({
                              title: `Remove ${p.name}?`,
                              message: 'They are disconnected from this room right away.',
                              confirmLabel: 'Remove',
                              tone: 'danger',
                            });
                            if (ok) run(p.id, () => api.removePeer(p.id));
                          }}
                          className="rounded-lg p-2 text-zinc-500 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40"
                        >
                          {busy === p.id ? <Loader2 className="size-4 animate-spin" /> : <UserX className="size-4" />}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500">
                  <Activity className="size-3.5" /> Created {ago(room.created_at)} · {fullTime(room.created_at)}
                </span>
                {err && <span className="text-xs text-rose-300">{err}</span>}
                <button
                  disabled={!!busy}
                  onClick={async () => {
                    const ok = await ask({
                      title: 'Delete this room?',
                      message: "Everyone in it is disconnected and its messages are erased. This can't be undone.",
                      confirmLabel: 'Delete room',
                      tone: 'danger',
                    });
                    if (ok) run('room', () => api.deleteRoom(room.id));
                  }}
                  className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-rose-300 ring-1 ring-rose-400/25 transition-colors ring-inset hover:bg-rose-500/10 disabled:opacity-40"
                >
                  {busy === 'room' ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                  Delete room
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
