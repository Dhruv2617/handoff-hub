import { AnimatePresence, motion } from 'motion/react';
import { AlertTriangle, Zap } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export type ConfirmOptions = {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** danger: destructive (red); default: a normal choice (violet). */
  tone?: 'danger' | 'default';
};

type Pending = ConfirmOptions & { resolve: (ok: boolean) => void };

const ConfirmContext = createContext<(o: ConfirmOptions) => Promise<boolean>>(() => Promise.resolve(false));

/** Ask before an action: `if (await confirm({ title: 'Delete?' })) ...` */
export function useConfirm() {
  return useContext(ConfirmContext);
}

/** Renders one centered, animated confirm dialog for the whole app. */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);

  const ask = useCallback(
    (o: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setPending({ ...o, resolve });
      }),
    [],
  );

  const close = useCallback(
    (ok: boolean) => {
      setPending((p) => {
        p?.resolve(ok);
        return null;
      });
    },
    [],
  );

  return (
    <ConfirmContext.Provider value={ask}>
      {children}
      {createPortal(
        <AnimatePresence>{pending && <Dialog key="confirm" {...pending} onClose={close} />}</AnimatePresence>,
        document.body,
      )}
    </ConfirmContext.Provider>
  );
}

function Dialog({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'default',
  onClose,
}: ConfirmOptions & { onClose: (ok: boolean) => void }) {
  const okRef = useRef<HTMLButtonElement>(null);
  const danger = tone === 'danger';

  useEffect(() => {
    okRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose(false);
    };
    window.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4">
      <motion.div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        onClick={() => onClose(false)}
      />
      <motion.div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        className="relative w-full max-w-sm overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/95 p-6 text-center shadow-2xl shadow-black/60"
        initial={{ opacity: 0, scale: 0.9, y: 16 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 8, transition: { duration: 0.15 } }}
        transition={{ type: 'spring', stiffness: 380, damping: 28 }}
      >
        {/* soft glow behind the icon */}
        <div
          className={`pointer-events-none absolute -top-16 left-1/2 size-40 -translate-x-1/2 rounded-full blur-3xl ${
            danger ? 'bg-rose-500/25' : 'bg-violet-500/25'
          }`}
        />
        <motion.div
          className={`relative mx-auto mb-4 grid size-12 place-items-center rounded-full ring-1 ring-inset ${
            danger ? 'bg-rose-500/15 text-rose-300 ring-rose-400/30' : 'bg-violet-500/15 text-violet-200 ring-violet-400/30'
          }`}
          initial={{ scale: 0.4, rotate: -20 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={{ type: 'spring', stiffness: 420, damping: 16, delay: 0.05 }}
        >
          <motion.span
            className={`absolute inset-0 rounded-full ${danger ? 'bg-rose-400/20' : 'bg-violet-400/20'}`}
            animate={{ scale: [1, 1.5], opacity: [0.6, 0] }}
            transition={{ duration: 1.6, repeat: Infinity, ease: 'easeOut' }}
          />
          {danger ? <AlertTriangle className="relative size-5" /> : <Zap className="relative size-5" />}
        </motion.div>

        <h2 id="confirm-title" className="relative text-base font-semibold text-zinc-100">
          {title}
        </h2>
        {message && <p className="relative mt-2 text-sm leading-relaxed text-zinc-400">{message}</p>}

        <div className="relative mt-6 grid grid-cols-2 gap-2.5">
          <button
            onClick={() => onClose(false)}
            className="rounded-xl px-4 py-2.5 text-sm font-medium text-zinc-300 ring-1 ring-white/10 transition-colors ring-inset hover:bg-white/5"
          >
            {cancelLabel}
          </button>
          <motion.button
            ref={okRef}
            whileHover={{ scale: 1.03 }}
            whileTap={{ scale: 0.97 }}
            onClick={() => onClose(true)}
            className={`rounded-xl px-4 py-2.5 text-sm font-semibold text-white shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${
              danger
                ? 'bg-gradient-to-r from-rose-500 to-pink-500 shadow-rose-500/25'
                : 'bg-gradient-to-r from-violet-500 to-cyan-500 shadow-violet-500/25'
            }`}
          >
            {confirmLabel}
          </motion.button>
        </div>
      </motion.div>
    </div>
  );
}
