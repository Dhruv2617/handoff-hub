export type SendType = 'update' | 'handoff' | 'question';
export type ComposePref = { to: string; type: SendType };
const TYPES: SendType[] = ['update', 'handoff', 'question'];
const key = (roomId: string) => `hh:compose:${roomId}`;

/** Last recipient and type for this room, kept across reloads. */
export function loadPref(roomId: string): ComposePref {
  try {
    const p = JSON.parse(localStorage.getItem(key(roomId)) ?? '{}');
    return {
      to: typeof p.to === 'string' && p.to ? p.to : '*',
      type: TYPES.includes(p.type) ? p.type : 'update',
    };
  } catch {
    return { to: '*', type: 'update' };
  }
}

export function savePref(roomId: string, pref: ComposePref): void {
  try {
    localStorage.setItem(key(roomId), JSON.stringify(pref));
  } catch {
    // storage blocked: the choice just lasts until reload
  }
}
