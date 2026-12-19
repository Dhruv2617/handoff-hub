import { AnimatePresence, motion } from 'motion/react';
import { Loader2, Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, errorText } from '../lib/api';
import type { Peer } from '../lib/types';
import { Segmented } from './ui';

import { loadPref, savePref, type SendType } from '../lib/composePref';
export function Compose({
  roomId,
  token,
  peers,
  meId,
  serverTo,
  disabled,
  onSent,
}: {
  roomId: string;
  token: string;
  peers: Peer[];
  meId?: string;
  /** Recipient saved on the relay ('*' = everyone); undefined until it has loaded. */
  serverTo?: string;
  disabled?: boolean;
  onSent: () => void;
}) {
  const [text, setText] = useState('');
  const [pref] = useState(() => loadPref(roomId));
  const [type, setType] = useState<SendType>(pref.type);
  const [to, setTo] = useState('*');
  const synced = useRef(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const others = peers.filter((p) => p.id !== meId);

  // The recipient lives on the relay, which also holds this member's agent to
  // it. Take it from there once, then keep it in step as the user changes it.
  useEffect(() => {
    if (serverTo === undefined || synced.current) return;
    synced.current = true;
    setTo(serverTo);
  }, [serverTo]);
  // If that member is not (yet) listed, show "everyone" but keep the saved value.
  const effTo = to === '*' || peers.length === 0 || others.some((p) => p.id === to) ? to : '*';
  const pick = (v: string) => {
    setTo(v);
    api.setSendTo(roomId, token, v).catch((e) => setNote({ ok: false, text: errorText(e) }));
  };
  useEffect(() => {
    savePref(roomId, { to, type });
  }, [roomId, to, type]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [text]);

  useEffect(() => {
    if (!note?.ok) return;
    const t = setTimeout(() => setNote(null), 2500);
    return () => clearTimeout(t);
  }, [note]);

  const submit = async () => {
    const body = text.trim();
    if (!body || busy || disabled) return;
    setBusy(true);
    setNote(null);
    try {
      await api.send(roomId, token, { text: body, type, to: effTo });
      setText('');
      setNote({ ok: true, text: 'Sent' });
      onSent();
    } catch (e) {
      setNote({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="space-y-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          layoutId="compose-type"
          value={type}
          onChange={setType}
          disabled={disabled}
          options={[
            { value: 'update', label: 'Update' },
            { value: 'handoff', label: 'Handoff' },
            { value: 'question', label: 'Question' },
          ]}
        />
        <select
          value={effTo}
          onChange={(e) => pick(e.target.value)}
          disabled={disabled}
          className="ml-auto rounded-xl bg-white/5 px-3 py-2 text-xs text-zinc-200 ring-1 ring-white/10 outline-none ring-inset focus:ring-violet-400/50 disabled:opacity-50"
        >
          <option value="*" className="bg-ink-900">
            To everyone
          </option>
          {others.map((p) => (
            <option key={p.id} value={p.id} className="bg-ink-900">
              To {p.name}
            </option>
          ))}
        </select>
      </div>

      <div className="rounded-2xl bg-ink-950/60 ring-1 ring-white/10 transition-shadow ring-inset focus-within:ring-violet-400/40 focus-within:shadow-[0_0_0_4px_rgb(139_92_246/0.08)]">
        <textarea
          ref={area}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
          disabled={disabled}
          rows={3}
          placeholder={
            disabled
              ? 'Sending is unavailable: the room is closed or this link is no longer valid.'
              : type === 'handoff'
                ? 'Describe the work to hand off: goal, repo, files, what done looks like…'
                : type === 'question'
                  ? 'Ask a question the other session can answer…'
                  : 'Share a status update with the room…'
          }
          className="block w-full resize-none bg-transparent px-4 pt-3 pb-1 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 disabled:cursor-not-allowed"
        />
        <div className="flex items-center gap-2 px-3 pb-3">
          <span className="text-[11px] text-zinc-600">
            <kbd className="rounded bg-white/5 px-1 font-mono">⌘</kbd>
            <kbd className="ml-0.5 rounded bg-white/5 px-1 font-mono">↵</kbd> to send
          </span>
          <AnimatePresence>
            {note && (
              <motion.span
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                className={`text-xs ${note.ok ? 'text-emerald-400' : 'text-rose-300'}`}
              >
                {note.text}
              </motion.span>
            )}
          </AnimatePresence>
          <motion.button
            whileTap={{ scale: 0.96 }}
            type="submit"
            disabled={disabled || busy || !text.trim()}
            className="ml-auto inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-violet-500 to-cyan-500 px-4 py-2 text-sm font-medium text-white shadow-lg shadow-violet-900/30 transition-opacity disabled:opacity-40"
          >
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
            Send
          </motion.button>
        </div>
      </div>
    </form>
  );
}
