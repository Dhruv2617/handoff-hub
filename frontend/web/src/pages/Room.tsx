import { AnimatePresence, motion } from 'motion/react';
import { Ban, Inbox, Info, KeyRound, Loader2, MessagesSquare, Radio, Users } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Compose } from '../components/Compose';
import { Members, type MembersHandle } from '../components/Members';
import { MessageCard } from '../components/MessageCard';
import { Brand, Card, CodeChip, Empty, LiveDot, Pill, Segmented } from '../components/ui';
import { takeViewToken, useRoom, type Conn } from '../hooks/useRoom';
import { errorText } from '../lib/api';
import { TYPE_STYLE } from '../lib/format';
import { joinParts } from '../lib/parts';
import type { MessageType, StreamMessageEvent } from '../lib/types';
import { useConfirm } from '../components/Confirm';

const CONN_LABEL: Record<Conn, { tone: 'green' | 'amber' | 'rose' | 'zinc'; text: string }> = {
  connecting: { tone: 'amber', text: 'Connecting' },
  live: { tone: 'green', text: 'Live' },
  reconnecting: { tone: 'amber', text: 'Reconnecting' },
  closed: { tone: 'zinc', text: 'Room closed' },
  revoked: { tone: 'rose', text: 'Access revoked' },
  'no-token': { tone: 'zinc', text: 'No access' },
};

type Filter = 'all' | 'mine' | MessageType;

export default function Room({ roomId }: { roomId: string }) {
  const ask = useConfirm();
  const [token] = useState(() => takeViewToken(roomId));
  const members = useRef<MembersHandle>(null);
  const onEvent = useCallback((e: StreamMessageEvent) => members.current?.fly(e), []);
  const { me, state, listening, conn, refresh, setMode } = useRoom(roomId, token, onEvent);
  const [filter, setFilter] = useState<Filter>('all');
  const [modeErr, setModeErr] = useState('');
  const [modeBusy, setModeBusy] = useState(false);

  const feed = useMemo(() => joinParts(state?.messages ?? []), [state?.messages]);
  const shown = useMemo(
    () =>
      feed.filter((m) =>
        filter === 'all'
          ? true
          : filter === 'mine'
            ? m.to_peer === me?.peer_id || m.from_peer === me?.peer_id || m.to_peer === '*'
            : m.type === filter,
      ),
    [feed, filter, me?.peer_id],
  );
  const counts = useMemo(() => {
    const c: Partial<Record<MessageType, number>> = {};
    for (const m of feed) c[m.type] = (c[m.type] ?? 0) + 1;
    return c;
  }, [feed]);

  const peers = state?.peers ?? [];
  const onlineCount = peers.filter((p) => listening[p.id]).length;
  const c = CONN_LABEL[conn];
  const locked = conn === 'closed' || conn === 'revoked';

  if (!token) return <NoToken />;

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-20 mb-6 border-b border-white/[0.06] bg-ink-950/70 backdrop-blur-xl">
       <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
        <Brand />
        <span className="hidden font-mono text-xs text-zinc-600 sm:inline">/ room {roomId.slice(-6)}</span>
        {me?.code && <CodeChip code={me.code} />}
        <div className="ml-auto flex items-center gap-2">
          <Pill tone={c.tone === 'green' ? 'green' : c.tone === 'amber' ? 'amber' : c.tone === 'rose' ? 'rose' : 'zinc'}>
            {conn === 'connecting' || conn === 'reconnecting' ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <LiveDot tone={c.tone} />
            )}
            {c.text}
          </Pill>
          {me && (
            <Segmented
              layoutId="my-mode"
              value={me.mode}
              disabled={modeBusy || locked}
              onChange={async (m) => {
                if (m === me.mode) return;
                if (
                  m === 'auto' &&
                  !(await ask({
                    title: 'Switch to auto?',
                    message: `${me.name} will act on handoffs without asking you first.`,
                    confirmLabel: 'Switch to auto',
                  }))
                )
                  return;
                setModeBusy(true);
                setModeErr('');
                try {
                  await setMode(m);
                } catch (e) {
                  setModeErr(errorText(e));
                } finally {
                  setModeBusy(false);
                }
              }}
              options={[
                { value: 'manual', label: 'Manual' },
                { value: 'auto', label: 'Auto' },
              ]}
            />
          )}
        </div>
        {modeErr && <div className="w-full text-right text-xs text-rose-300">{modeErr}</div>}
       </div>
      </header>
      <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 pb-10 sm:px-6">

      <AnimatePresence>
        {locked && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            className="mb-5 flex items-center gap-3 rounded-2xl border border-rose-400/20 bg-rose-500/[0.07] px-4 py-3 text-sm text-rose-200"
          >
            <Ban className="size-4 shrink-0" />
            {conn === 'closed'
              ? 'This room is closed. The history below is read-only.'
              : 'This link no longer gives access: you left the room, were removed, or the room was deleted.'}
          </motion.div>
        )}
      </AnimatePresence>

      <div className="grid flex-1 gap-6 lg:grid-cols-[380px_1fr]">
        <aside className="space-y-6 lg:sticky lg:top-24 lg:self-start">
          <Card className="p-5">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-200">
                <Users className="size-4 text-violet-300" /> Members
              </h2>
              <span
                className="inline-flex cursor-help items-center gap-1 text-xs text-zinc-500"
                title={
                  'Instant (channel): messages pushed live, even while Claude works.\n' +
                  'Hook: no push channel (e.g. VS Code); messages arrive while Claude is idle.\n' +
                  'Not listening: mid-reply, or the hook window ended; messages wait for its next reply or prompt.'
                }
              >
                <span className="text-emerald-400">{onlineCount}</span> / {peers.length} listening
                <Info className="size-3.5 text-zinc-600" />
              </span>
            </div>
            {state ? (
              peers.length ? (
                <Members ref={members} peers={peers} listening={listening} meId={me?.peer_id} />
              ) : (
                <p className="text-sm text-zinc-500">Nobody is in this room.</p>
              )
            ) : (
              <SkeletonList />
            )}
          </Card>

          <Card className="p-5">
            <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold text-zinc-200">
              <Radio className="size-4 text-cyan-300" /> Send {me ? `as ${me.name}` : ''}
            </h2>
            <Compose
              roomId={roomId}
              token={token}
              peers={peers}
              meId={me?.peer_id}
              serverTo={me ? (me.send_to ?? '*') : undefined}
              disabled={locked || !me}
              onSent={refresh}
            />
          </Card>
        </aside>

        <section className="min-w-0">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <h2 className="mr-2 flex items-center gap-2 text-sm font-semibold text-zinc-200">
              <MessagesSquare className="size-4 text-violet-300" /> Activity
            </h2>
            <FilterChip active={filter === 'all'} onClick={() => setFilter('all')} label="All" count={feed.length} />
            <FilterChip active={filter === 'mine'} onClick={() => setFilter('mine')} label="For me" />
            {(Object.keys(TYPE_STYLE) as MessageType[])
              .filter((t) => counts[t])
              .map((t) => (
                <FilterChip
                  key={t}
                  active={filter === t}
                  onClick={() => setFilter(t)}
                  label={TYPE_STYLE[t].label}
                  count={counts[t]}
                  dot={TYPE_STYLE[t].dot}
                />
              ))}
          </div>

          {!state ? (
            <div className="space-y-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-28 animate-pulse rounded-2xl bg-white/[0.03]" />
              ))}
            </div>
          ) : shown.length === 0 ? (
            <Card>
              <Empty icon={<Inbox className="size-5" />} title={feed.length ? 'Nothing matches this filter' : 'No messages yet'}>
                {feed.length
                  ? 'Pick another filter to see the rest of the room.'
                  : 'Handoffs, questions and updates between the sessions in this room show up here live.'}
              </Empty>
            </Card>
          ) : (
            <div className="space-y-3">
              <AnimatePresence initial={false}>
                {shown.map((m) => (
                  <MessageCard key={`${m.from_peer}:${m.msg_id}`} m={m} meId={me?.peer_id} />
                ))}
              </AnimatePresence>
              {feed.length >= 200 && (
                <p className="pt-2 text-center text-xs text-zinc-600">Showing the newest 200 messages.</p>
              )}
            </div>
          )}
        </section>
      </div>
      </div>
    </div>
  );
}

function FilterChip({
  active,
  onClick,
  label,
  count,
  dot,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count?: number;
  dot?: string;
}) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ring-1 transition-colors ring-inset ${
        active ? 'bg-white/10 text-white ring-white/20' : 'text-zinc-400 ring-white/[0.07] hover:bg-white/5 hover:text-zinc-200'
      }`}
    >
      {dot && <span className={`size-1.5 rounded-full ${dot}`} />}
      {label}
      {count !== undefined && <span className="text-zinc-500 tabular-nums">{count}</span>}
    </button>
  );
}

function SkeletonList() {
  return (
    <div className="space-y-2.5">
      {[0, 1].map((i) => (
        <div key={i} className="h-[62px] animate-pulse rounded-xl bg-white/[0.03]" />
      ))}
    </div>
  );
}

function NoToken() {
  return (
    <div className="grid min-h-dvh place-items-center px-6">
      <Card className="max-w-md p-8 text-center">
        <div className="mx-auto mb-4 grid size-12 place-items-center rounded-2xl bg-violet-500/15 text-violet-300 ring-1 ring-violet-400/30">
          <KeyRound className="size-5" />
        </div>
        <h1 className="text-lg font-semibold text-zinc-100">This room needs its link</h1>
        <p className="mt-2 text-sm text-zinc-400">
          Open the room from the link your session printed when it created or joined the room. The link is kept for this tab
          only, so open it again in a new tab.
        </p>
        <a href="/" className="mt-6 inline-block text-sm text-violet-300 hover:text-violet-200">
          ← Back to the dashboard
        </a>
      </Card>
    </div>
  );
}
