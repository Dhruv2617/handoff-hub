import type { GlobalState, Me, RoomState } from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, init);
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const code = body && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : `http_${res.status}`;
    throw new ApiError(res.status, code);
  }
  return body as T;
}

const viewHeaders = (token: string, extra: Record<string, string> = {}) =>
  token ? { ...extra, 'X-View-Token': token } : extra;

export const api = {
  config: () => call<{ relay_url: string }>('/api/config'),
  state: () => call<GlobalState>('/api/state'),
  roomState: (id: string, token: string) =>
    call<RoomState>(`/api/room/${encodeURIComponent(id)}/state`, { headers: viewHeaders(token) }),
  whoami: (id: string, token: string) =>
    call<Me>(`/api/room/${encodeURIComponent(id)}/whoami`, { headers: viewHeaders(token) }),
  send: (id: string, token: string, body: { text: string; type: string; to: string }) =>
    call<unknown>(`/api/room/${encodeURIComponent(id)}/send`, {
      method: 'POST',
      headers: viewHeaders(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    }),
  setMode: (id: string, token: string, mode: 'auto' | 'manual') =>
    call<unknown>(`/api/room/${encodeURIComponent(id)}/mode`, {
      method: 'POST',
      headers: viewHeaders(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ mode }),
    }),
  setSendTo: (id: string, token: string, to: string) =>
    call<unknown>(`/api/room/${encodeURIComponent(id)}/sendto`, {
      method: 'POST',
      headers: viewHeaders(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ to }),
    }),
  deleteRoom: (id: string) =>
    fetch(`/api/admin/pairings/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(okOrThrow),
  removePeer: (id: string) =>
    fetch(`/api/admin/peers/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(okOrThrow),
};

async function okOrThrow(res: Response): Promise<void> {
  if (res.ok) return;
  let code = `http_${res.status}`;
  try {
    const b = await res.json();
    if (b && b.error) code = String(b.error);
  } catch {
    // keep the status code
  }
  throw new ApiError(res.status, code);
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'secret_detected':
        return 'Refused: the text looks like it contains a secret (key, token or password). Remove it and send again.';
      case 'rate_limited':
        return 'Rate limit reached. Try again in a while.';
      case 'bad_view_token':
        return 'This page link is not valid for this room any more.';
      case 'admin_disabled':
        return 'Sending from the page is disabled on this server.';
      case 'relay_timeout':
        return 'The relay did not answer in time. It may still have been delivered; check the feed before resending.';
      case 'relay_unreachable':
        return 'The relay is unreachable right now.';
      case 'bad_recipient':
        return 'That member is not in the room any more.';
      case 'not_paired':
        return 'The room is closed.';
      default:
        return `Failed: ${e.code}`;
    }
  }
  return 'The viewer is unreachable.';
}
