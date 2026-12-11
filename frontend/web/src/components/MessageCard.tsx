import { motion } from 'motion/react';
import { ArrowRight, Check, ChevronDown, Copy, Users } from 'lucide-react';
import { useState } from 'react';
import { ago, fullTime, typeStyle } from '../lib/format';
import type { JoinedMessage } from '../lib/parts';
import { Avatar, TypeBadge } from './ui';

const COLLAPSE_AT = 600;

export function MessageCard({ m, meId, compact }: { m: JoinedMessage; meId?: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const long = (m.text?.length ?? 0) > COLLAPSE_AT || (m.text?.split('\n').length ?? 0) > 12;
  const mine = meId && m.from_peer === meId;
  const toMe = meId && m.to_peer === meId;
  const s = typeStyle(m.type);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(m.text ?? '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // clipboard blocked: nothing to do
    }
  };

  return (
    <motion.article
      layout="position"
      initial={{ opacity: 0, y: 12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
      className={`group relative overflow-hidden rounded-2xl border bg-ink-900/70 backdrop-blur ${
        toMe ? 'border-violet-400/30' : 'border-white/[0.07]'
      } ${compact ? 'p-3' : 'p-4'}`}
    >
      <span className="absolute inset-y-0 left-0 w-0.5" style={{ background: s.glow, opacity: 0.7 }} />
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <Avatar id={m.from_peer} name={m.from_name ?? m.from_peer} size={compact ? 22 : 26} />
        <span className="text-sm font-medium text-zinc-100">
          {m.from_name ?? m.from_peer}
          {mine && <span className="ml-1 text-xs font-normal text-zinc-500">(you)</span>}
        </span>
        <ArrowRight className="size-3.5 text-zinc-600" />
        {m.to_peer === '*' ? (
          <span className="inline-flex items-center gap-1 text-sm text-zinc-400">
            <Users className="size-3.5" /> everyone
          </span>
        ) : (
          <span className="text-sm text-zinc-300">
            {m.to_name ?? m.to_peer}
            {toMe && <span className="ml-1 text-xs text-violet-300">(you)</span>}
          </span>
        )}
        <TypeBadge type={m.type} />
        {m.partsTotal && m.partsTotal > 1 && (
          <span className="rounded-md bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
            {m.partsTotal} parts{m.partsMissing ? `, ${m.partsMissing} pending` : ''}
          </span>
        )}
        <time className="ml-auto text-xs text-zinc-500 tabular-nums" title={fullTime(m.created_at)}>
          {ago(m.created_at)}
        </time>
      </header>

      <div className="relative mt-3">
        <pre
          className={`font-sans text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-zinc-300 ${
            long && !open ? 'max-h-56 overflow-hidden' : ''
          }`}
        >
          {m.text || <span className="text-zinc-600 italic">(empty)</span>}
        </pre>
        {long && !open && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-ink-900 to-transparent" />
        )}
      </div>

      <footer className="mt-2 flex items-center gap-2 text-xs text-zinc-500">
        {long && (
          <button
            onClick={() => setOpen((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-white/5 hover:text-zinc-300"
          >
            <ChevronDown className={`size-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
            {open ? 'Show less' : `Show all (${(m.text ?? '').length.toLocaleString()} chars)`}
          </button>
        )}
        {m.status && m.status !== 'delivered' && (
          <span className="rounded-md bg-white/5 px-1.5 py-0.5 text-[11px] text-zinc-400">{m.status}</span>
        )}
        <span className="font-mono text-[10px] text-zinc-600">#{m.seq}</span>
        <button
          onClick={copy}
          className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-1 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-white/5 hover:text-zinc-300 focus-visible:opacity-100"
          aria-label="Copy message text"
        >
          {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </footer>
    </motion.article>
  );
}
