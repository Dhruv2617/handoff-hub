import type { Directory } from './directory.js';
import type { Room } from './room.js';

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  ASSETS: Fetcher;
  /** Secret: `wrangler secret put HH_ADMIN_TOKEN`. Unset = admin routes disabled. */
  HH_ADMIN_TOKEN?: string;
  HH_RATE_PER_HOUR?: string;
  HH_PAIR_RATE_PER_HOUR?: string;
  HH_RETENTION_DAYS?: string;
  /** Max SSE stream lifetime in seconds (default 300, 0 = unlimited). */
  HH_SSE_MAX_SECONDS?: string;
  HH_PUBLIC_RELAY_URL?: string;
}

export const envNumber = (v: string | undefined, dflt: number): number => {
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : dflt;
};
