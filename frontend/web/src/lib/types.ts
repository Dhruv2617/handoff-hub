// Shapes served by frontend/view.py (rows of the relay's sqlite db) and by the
// relay's room stream (/v1/rooms/<id>/stream).

export type MessageType = 'handoff' | 'question' | 'reply' | 'update' | 'done' | 'rejected';

/** How a listening member gets messages: the MCP push channel, or the
 * Stop-hook long-poll (VS Code and other hosts without the channel). */
export type Listening = 'channel' | 'hook';

export type Peer = {
  id: string;
  pairing_id: string;
  name: string;
  role: string;
  prefix: string;
  mode: 'auto' | 'manual';
  last_seen: number | null;
  delivery: string;
  /** Room state only: the relay stamped this member as listening recently. */
  online?: boolean;
  /** Room state only: how it is listening, or null when it is not. */
  listening?: Listening | null;
};

export type Message = {
  msg_id: string;
  pairing_id: string;
  feature_id: string;
  from_peer: string;
  to_peer: string; // a peer id, or '*' for the whole room
  seq: number;
  type: MessageType;
  text: string;
  question_id: string | null;
  in_reply_to: string | null;
  status: string;
  created_at: string; // ISO
  from_name?: string;
  to_name?: string;
};

export type Pairing = {
  id: string;
  status: 'pending' | 'active' | 'closed';
  created_at: number; // epoch seconds
  message_count: number;
  last_activity: string | null; // ISO, newest message
};

/** The open dashboard: rooms and members only, never message text. */
export type GlobalState = {
  pairings: Pairing[];
  peers: Peer[];
};

export type RoomState = { peers: Peer[]; messages: Message[] };

export type Me = { peer_id: string; name: string; mode: 'auto' | 'manual'; code?: string; send_to?: string | null };

/** Relay room-stream events. */
export type RosterEvent = {
  peers: { id: string; name: string; role: string; prefix: string; mode?: string }[];
  online: string[];
  /** peer id -> how it listens (newer relays only). */
  listening?: Record<string, Listening>;
};
export type StreamMessageEvent = Pick<Message, 'msg_id' | 'from_peer' | 'to_peer' | 'type' | 'seq'>;
