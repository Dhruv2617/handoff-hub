import type { ReactNode } from 'react';
import { Check, CircleOff, Copy, RefreshCw, Zap } from 'lucide-react';
import { useState } from 'react';
import { LISTEN_INFO, emojiFor, gradientFor, typeStyle } from '../lib/format';
import type { Listening } from '../lib/types';

function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <defs>
        <linearGradient id="hh-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#a78bfa" />
          <stop offset="1" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="9" fill="url(#hh-g)" opacity="0.18" />
      <rect x="1" y="1" width="30" height="30" rx="9" fill="none" stroke="url(#hh-g)" strokeOpacity="0.6" />
      <circle cx="11" cy="16" r="4" fill="url(#hh-g)" />
      <circle cx="21" cy="16" r="4" fill="none" stroke="url(#hh-g)" strokeWidth="2" />
      <path d="M15 16h2" stroke="url(#hh-g)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function Brand({ children }: { children?: ReactNode }) {
  return (
    <a href="/" className="flex items-center gap-2.5 group">
      <Logo />
      <span className="font-semibold tracking-tight text-zinc-100 group-hover:text-white">
        Handoff <span className="text-gradient">Hub</span>
      </span>
      {children}
    </a>
  );
}

export function Avatar({
  id,
  name,
  size = 40,
  online,
  pulse,
}: {
  id: string;
  name: string;
  size?: number;
  online?: boolean;
  pulse?: boolean;
}) {
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <div
        className={`grid h-full w-full place-items-center rounded-xl bg-gradient-to-br ${gradientFor(id)} font-semibold text-white shadow-lg shadow-black/30`}
        style={{ fontSize: size * 0.5 }}
      >
        {emojiFor(id, name)}
      </div>
      {online !== undefined && (
        <span className="absolute -right-0.5 -bottom-0.5 grid size-3.5 place-items-center rounded-full bg-ink-900">
          {online && pulse !== false && (
            <span className="absolute inline-flex size-2.5 animate-ping rounded-full bg-emerald-400 opacity-60" />
          )}
          <span className={`relative inline-flex size-2.5 rounded-full ${online ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
        </span>
      )}
    </div>
  );
}

export function TypeBadge({ type }: { type: string }) {
  const s = typeStyle(type);
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${s.chip}`}>
      <span className={`size-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

export function Pill({ tone, children }: { tone: 'green' | 'amber' | 'zinc' | 'rose' | 'violet'; children: ReactNode }) {
  const tones = {
    green: 'bg-emerald-500/10 text-emerald-300 ring-emerald-400/25',
    amber: 'bg-amber-500/10 text-amber-300 ring-amber-400/25',
    zinc: 'bg-white/5 text-zinc-400 ring-white/10',
    rose: 'bg-rose-500/10 text-rose-300 ring-rose-400/25',
    violet: 'bg-violet-500/10 text-violet-300 ring-violet-400/25',
  };
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${tones[tone]}`}>
      {children}
    </span>
  );
}

export function LiveDot({ tone = 'green' }: { tone?: 'green' | 'amber' | 'rose' | 'zinc' }) {
  const c = { green: 'bg-emerald-400', amber: 'bg-amber-400', rose: 'bg-rose-400', zinc: 'bg-zinc-500' }[tone];
  return (
    <span className="relative inline-flex size-2">
      {tone === 'green' && <span className={`absolute inline-flex h-full w-full animate-ping rounded-full ${c} opacity-60`} />}
      <span className={`relative inline-flex size-2 rounded-full ${c}`} />
    </span>
  );
}

export function Card({ className = '', children }: { className?: string; children: ReactNode }) {
  return <div className={`glass rounded-2xl ${className}`}>{children}</div>;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: { value: T; label: ReactNode }[];
  onChange: (v: T) => void;
  disabled?: boolean;
  layoutId?: string;
}) {
  return (
    <div className="inline-flex rounded-xl bg-white/5 p-1 ring-1 ring-white/10 ring-inset">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`relative rounded-lg px-3 py-1.5 text-xs font-medium transition-all duration-200 disabled:opacity-50 ${
            value === o.value
              ? 'bg-gradient-to-r from-violet-500/40 to-cyan-500/30 text-white shadow-sm ring-1 ring-white/15 ring-inset'
              : 'text-zinc-400 hover:text-zinc-200'
          }`}
        >
          <span className="relative">{o.label}</span>
        </button>
      ))}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
      <div className="grid size-12 place-items-center rounded-2xl bg-white/5 text-zinc-400 ring-1 ring-white/10">{icon}</div>
      <div className="font-medium text-zinc-200">{title}</div>
      {children && <div className="max-w-sm text-sm text-zinc-500">{children}</div>}
    </div>
  );
}

/** Small badge: how a member is listening (channel, hook, or not at all). */
export function ListenBadge({ via, compact }: { via: Listening | null; compact?: boolean }) {
  const info = LISTEN_INFO[via ?? 'none'];
  const tone =
    via === 'channel'
      ? 'text-emerald-300 bg-emerald-500/10 ring-emerald-400/25'
      : via === 'hook'
        ? 'text-amber-300 bg-amber-500/10 ring-amber-400/25'
        : 'text-zinc-400 bg-white/5 ring-white/10';
  const icon = via === 'channel' ? <Zap className="size-3" /> : via === 'hook' ? <RefreshCw className="size-3" /> : <CircleOff className="size-3" />;
  return (
    <span
      title={info.tip}
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-px text-[11px] font-medium ring-1 ring-inset ${tone}`}
    >
      {icon}
      {compact ? (via === 'channel' ? 'Instant' : via === 'hook' ? 'Hook' : 'Not listening') : info.label}
    </span>
  );
}

/** The room's pair code, one click to copy, so a member can invite others. */
export function CodeChip({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(code).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };
  return (
    <button
      type="button"
      onClick={copy}
      title="Pair code: others join with /handoff-hub:pair CODE. Click to copy."
      className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 font-mono text-xs tracking-wider text-zinc-200 transition hover:bg-white/[0.08]"
    >
      <span className="text-zinc-500">code</span> {code}
      {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5 text-zinc-500" />}
    </button>
  );
}
