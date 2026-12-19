import type { Listening, MessageType, Peer } from './types';

const ONLINE_WINDOW_SECONDS = 150;

export function isOnline(p: Peer, nowSec = Date.now() / 1000): boolean {
  if (typeof p.online === 'boolean') return p.online;
  return !!p.last_seen && nowSec - p.last_seen < ONLINE_WINDOW_SECONDS;
}

/** "just now", "5m ago", "3h ago", "2d ago", or a date. */
export function ago(when: string | number | null | undefined, now = Date.now()): string {
  if (when === null || when === undefined || when === '') return 'never';
  const ms = typeof when === 'number' ? when * 1000 : Date.parse(when);
  if (Number.isNaN(ms)) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function fullTime(when: string | number): string {
  const ms = typeof when === 'number' ? when * 1000 : Date.parse(when);
  return Number.isNaN(ms) ? '' : new Date(ms).toLocaleString();
}

export const TYPE_STYLE: Record<MessageType, { label: string; chip: string; dot: string; glow: string }> = {
  handoff: {
    label: 'Handoff',
    chip: 'bg-violet-500/15 text-violet-300 ring-violet-400/30',
    dot: 'bg-violet-400',
    glow: '#a78bfa',
  },
  question: {
    label: 'Question',
    chip: 'bg-amber-500/15 text-amber-300 ring-amber-400/30',
    dot: 'bg-amber-400',
    glow: '#fbbf24',
  },
  reply: {
    label: 'Reply',
    chip: 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/30',
    dot: 'bg-emerald-400',
    glow: '#34d399',
  },
  update: {
    label: 'Update',
    chip: 'bg-sky-500/15 text-sky-300 ring-sky-400/30',
    dot: 'bg-sky-400',
    glow: '#38bdf8',
  },
  done: {
    label: 'Done',
    chip: 'bg-lime-500/15 text-lime-300 ring-lime-400/30',
    dot: 'bg-lime-400',
    glow: '#a3e635',
  },
  rejected: {
    label: 'Rejected',
    chip: 'bg-rose-500/15 text-rose-300 ring-rose-400/30',
    dot: 'bg-rose-400',
    glow: '#fb7185',
  },
};

export const typeStyle = (t: string) => TYPE_STYLE[t as MessageType] ?? TYPE_STYLE.update;

const GRADIENTS = [
  'from-violet-500 to-fuchsia-500',
  'from-cyan-400 to-blue-500',
  'from-emerald-400 to-teal-500',
  'from-amber-400 to-orange-500',
  'from-rose-400 to-pink-500',
  'from-indigo-400 to-violet-500',
  'from-lime-400 to-emerald-500',
  'from-sky-400 to-indigo-500',
];

export function gradientFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return GRADIENTS[h % GRADIENTS.length]!;
}

const ANIMALS: Record<string, string> = {
  panda: '🐼', heron: '🦩', fox: '🦊', owl: '🦉', otter: '🦦', lynx: '🐱', wolf: '🐺', bear: '🐻',
  falcon: '🦅', eagle: '🦅', hawk: '🦅', tiger: '🐯', lion: '🦁', koala: '🐨', whale: '🐋',
  dolphin: '🐬', finch: '🐦', raven: '🐦‍⬛', crane: '🦢', swan: '🦢', gecko: '🦎', lizard: '🦎',
  rabbit: '🐰', hare: '🐰', deer: '🦌', moose: '🫎', seal: '🦭', shark: '🦈', octopus: '🐙',
  crab: '🦀', frog: '🐸', turtle: '🐢', penguin: '🐧', badger: '🦡', beaver: '🦫', sloth: '🦥',
  camel: '🐪', horse: '🐴', zebra: '🦓', gorilla: '🦍', monkey: '🐵', cat: '🐱', dog: '🐶',
};
const FALLBACK_EMOJI = ['🦄', '🐙', '🚀', '⚡', '🔮', '🛰️', '🧩', '🌵', '🍀', '🎯', '🪐', '🔥'];

/** An emoji for a member: its animal when the name has one, else a stable pick from the id. */
export function emojiFor(id: string, name: string): string {
  for (const w of name.toLowerCase().split(/\s+/)) if (ANIMALS[w]) return ANIMALS[w]!;
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return FALLBACK_EMOJI[h % FALLBACK_EMOJI.length]!;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

export function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-3)}` : id;
}


/** How a member is listening, from room or dashboard state. */
export function listeningOf(p: Peer, nowSec = Date.now() / 1000): Listening | null {
  if (p.listening !== undefined) return p.listening;
  if (!isOnline(p, nowSec)) return null;
  return p.delivery === 'channel' ? 'channel' : 'hook';
}

export const LISTEN_INFO: Record<Listening | 'none', { label: string; hint: string; tip: string }> = {
  channel: {
    label: 'Instant · channel',
    hint: 'messages pushed live',
    tip: 'Push channel: messages arrive instantly, even while Claude is working.',
  },
  hook: {
    label: 'Hook · checks after each reply',
    hint: 'messages arrive when Claude is idle',
    tip: 'No push channel (e.g. VS Code): after each reply a hook waits on the relay, so messages arrive instantly while Claude is idle.',
  },
  none: {
    label: 'Not listening',
    hint: 'sees messages after its next reply or prompt',
    tip: 'Claude is mid-reply, or the hook window (58 min) ended. Messages wait on the relay until its next reply ends or the user types.',
  },
};
