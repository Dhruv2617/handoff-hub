import { z } from 'zod';

export const MessageType = z.enum(['handoff', 'question', 'reply', 'update', 'done', 'rejected']);
export type MessageType = z.infer<typeof MessageType>;

export const Mode = z.enum(['manual', 'auto']);
export type Mode = z.infer<typeof Mode>;

export const Role = z.string().max(40);
export type Role = z.infer<typeof Role>;

// Mirrors backend/src/hh_relay/schema.py SendInput exactly: same fields,
// limits and _check_type_rules refinements.
export const SendInput = z
  .object({
    type: MessageType,
    feature_id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9._-]+$/),
    text: z.string().min(1).max(32000),
    to: z.string().nullish(),
    in_reply_to: z.string().nullish(),
    wait: z.boolean().nullish(),
    supersedes: z.string().nullish(),
    client_msg_id: z.string(),
  })
  .superRefine((value, ctx) => {
    if (value.type === 'rejected') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "'rejected' is set by the relay, not by clients",
        path: ['type'],
      });
    }
    if (value.type === 'reply' && (value.in_reply_to === null || value.in_reply_to === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "'reply' requires in_reply_to",
        path: ['in_reply_to'],
      });
    }
    if (value.wait !== null && value.wait !== undefined && value.type !== 'question') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "'wait' may only be set when type is 'question'",
        path: ['wait'],
      });
    }
  });
export type SendInput = z.infer<typeof SendInput>;

// Mirrors backend/src/hh_relay/schema.py Message exactly.
export const Message = z.object({
  msg_id: z.string(),
  pairing_id: z.string(),
  from_peer: z.string(),
  to_peer: z.string(),
  feature_id: z.string(),
  type: MessageType,
  text: z.string(),
  seq: z.number().int(),
  question_id: z.string().nullable(),
  in_reply_to: z.string().nullable(),
  ref_msg_id: z.string().nullable(),
  wait: z.boolean().nullable(),
  supersedes: z.string().nullable(),
  status: z.enum(['delivered', 'accepted', 'rejected']),
  created_at: z.string(),
});
export type Message = z.infer<typeof Message>;
