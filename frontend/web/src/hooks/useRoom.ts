import { startPolling } from '../lib/poll';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { listeningOf } from '../lib/format';
import type { Listening, Me, Peer, RoomState, RosterEvent, StreamMessageEvent } from '../lib/types';

export type Conn = 'connecting' | 'live' | 'reconnecting' | 'closed' | 'revoked' | 'no-token';

const ROOM_POLL_MS = 15_000;

/** The view token comes once in ?as=; keep it for this tab only and take it
 * out of the address bar so it is not shared by accident. */
export function takeViewToken(roomId: string): string {
  const key = `hh_view_${roomId}`;
  const fromUrl = new URLSearchParams(location.search).get('as');
  if (fromUrl) {
    sessionStorage.setItem(key, fromUrl);
    history.replaceState(null, '', location.pathname);
    return fromUrl;
  }
  return sessionStorage.getItem(key) ?? '';
}

export function useRoom(roomId: string, token: string, onMessageEvent: (e: StreamMessageEvent) => void) {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<RoomState | null>(null);
  // peer id -> how it is listening; members not listed are not listening.
  const [listening, setListening] = useState<Record<string, Listening>>({});
  const [conn, setConn] = useState<Conn>(token ? 'connecting' : 'no-token');
  const connRef = useRef(conn);
  connRef.current = conn;
  const onMsg = useRef(onMessageEvent);
  onMsg.current = onMessageEvent;

  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      const s = await api.roomState(roomId, token);
      setState(s);
      // Presence from the db (stamped every ~60 s for listening members) is the
      // fallback; the stream's roster is fresher while it is connected.
      if (connRef.current !== 'live') {
        const next: Record<string, Listening> = {};
        for (const p of s.peers) {
          const via = listeningOf(p);
          if (via) next[p.id] = via;
        }
        setListening(next);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) setConn('revoked');
    }
  }, [roomId, token]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api
      .whoami(roomId, token)
      .then((m) => !cancelled && setMe(m))
      .catch((e) => {
        if (!cancelled && e instanceof ApiError && e.status === 403) setConn('revoked');
      });
    // The live stream carries new messages and roster changes; this poll is the
    // fallback, so it is slow and paused while the tab is hidden.
    const stopPolling = startPolling(refresh, ROOM_POLL_MS);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [roomId, token, refresh]);

  useEffect(() => {
    if (!token) return;
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const open = async () => {
      // Access is gone (left, removed, room deleted): retrying cannot help.
      if (connRef.current === 'revoked') return;
      let relay = '';
      try {
        relay = (await api.config()).relay_url.replace(/\/+$/, '');
      } catch {
        retry = setTimeout(open, 3000);
        return;
      }
      if (stopped) return;
      es = new EventSource(`${relay}/v1/rooms/${encodeURIComponent(roomId)}/stream?as=${encodeURIComponent(token)}`);
      es.onopen = () => setConn((c) => (c === 'closed' || c === 'revoked' ? c : 'live'));
      es.onerror = () => {
        if (!es) return;
        if (es.readyState === EventSource.CLOSED) {
          // The browser gave up (e.g. 403 after removal). Check why, then retry.
          es.close();
          es = null;
          setConn((c) => (c === 'closed' || c === 'revoked' ? c : 'reconnecting'));
          refresh();
          if (!stopped) retry = setTimeout(open, 5000);
        } else {
          setConn((c) => (c === 'closed' || c === 'revoked' ? c : 'reconnecting'));
        }
      };
      es.addEventListener('roster', (e) => {
        try {
          const r = JSON.parse((e as MessageEvent).data) as RosterEvent;
          // Older relays send only the online list: count those as the hook.
          const next: Record<string, Listening> = {};
          for (const id of r.online) next[id] = r.listening?.[id] ?? 'hook';
          setListening(next);
          setState((s) => {
            if (!s) return s;
            const known = new Map(s.peers.map((p) => [p.id, p]));
            const peers: Peer[] = r.peers.map((p) => ({
              ...(known.get(p.id) ?? { pairing_id: roomId, last_seen: null, delivery: '' }),
              id: p.id,
              name: p.name,
              role: p.role,
              prefix: p.prefix,
              mode: (p.mode as Peer['mode']) ?? known.get(p.id)?.mode ?? 'manual',
            }));
            return { ...s, peers };
          });
        } catch {
          // ignore a malformed event
        }
      });
      es.addEventListener('message', (e) => {
        try {
          onMsg.current(JSON.parse((e as MessageEvent).data) as StreamMessageEvent);
        } catch {
          // ignore
        }
        refresh();
      });
      es.addEventListener('closed', () => {
        es?.close();
        es = null;
        setConn('closed');
        stopped = true;
      });
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      es?.close();
    };
  }, [roomId, token, refresh]);

  const setMode = useCallback(
    async (mode: 'auto' | 'manual') => {
      await api.setMode(roomId, token, mode);
      setMe((m) => (m ? { ...m, mode } : m));
      refresh();
    },
    [roomId, token, refresh],
  );

  return { me, state, listening, conn, refresh, setMode };
}
