import { z } from "zod";

/** One person heard in the voice channel, resolved to their Foundry identity. */
export const ParticipantSchema = z.object({
  discordId: z.string(),
  displayName: z.string(),
  character: z.string().nullable(),
  actorId: z.string().nullable(),
  isGm: z.boolean(),
});
export type Participant = z.infer<typeof ParticipantSchema>;

/** One speech burst from one speaker. Times are ms relative to session start. */
export const SegmentSchema = z.object({
  discordId: z.string(),
  startMs: z.number(),
  endMs: z.number(),
  file: z.string(),
});
export type Segment = z.infer<typeof SegmentSchema>;

/** data/sessions/<id>/timeline.json — written by the recorder, read by the worker. */
export const TimelineSchema = z.object({
  sessionId: z.string(),
  guildId: z.string(),
  channelId: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  sampleRate: z.number(),
  channels: z.number(),
  participants: z.array(ParticipantSchema),
  segments: z.array(SegmentSchema),
});
export type Timeline = z.infer<typeof TimelineSchema>;

/** One transcribed line. Times are seconds relative to session start. */
export const TranscriptLineSchema = z.object({
  t: z.number(),
  end: z.number(),
  discordId: z.string(),
  speaker: z.string(),
  character: z.string().nullable(),
  isGm: z.boolean(),
  text: z.string(),
});
export type TranscriptLine = z.infer<typeof TranscriptLineSchema>;

/** data/sessions/<id>/transcript.json — written by the worker. */
export const TranscriptSchema = z.object({
  sessionId: z.string(),
  model: z.string(),
  language: z.string().nullable(),
  createdAt: z.string(),
  lines: z.array(TranscriptLineSchema),
});
export type Transcript = z.infer<typeof TranscriptSchema>;

/** data/sessions/<id>/chatlog.json — exported by the Foundry module. */
export const ChatMessageSchema = z.object({
  id: z.string(),
  timestamp: z.number(), // epoch ms
  alias: z.string().nullable().default(null),
  actorId: z.string().nullable().default(null),
  userName: z.string().nullable().default(null),
  inCharacter: z.boolean().default(false),
  isRoll: z.boolean().default(false),
  whisper: z.boolean().default(false),
  flavor: z.string().nullable().default(null),
  content: z.string().default(""),
  rolls: z
    .array(z.object({ formula: z.string(), total: z.number().nullable(), flavor: z.string().nullable().default(null) }))
    .default([]),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const CombatSchema = z.object({
  id: z.string(),
  name: z.string().nullable().default(null),
  scene: z.string().nullable().default(null),
  round: z.number().default(0),
  startedAt: z.number().nullable().default(null),
  endedAt: z.number().nullable().default(null),
  combatants: z
    .array(
      z.object({
        name: z.string(),
        actorId: z.string().nullable().default(null),
        isNPC: z.boolean().default(false),
        defeated: z.boolean().default(false),
        hidden: z.boolean().default(false),
      }),
    )
    .default([]),
});
export type Combat = z.infer<typeof CombatSchema>;

/** The world's game system (Foundry's `game.system`), e.g. { id: "pf1", title: "Pathfinder 1", version: "11.8" }. */
export const GameSystemSchema = z.object({
  id: z.string(),
  title: z.string().nullable().default(null),
  version: z.string().nullable().default(null),
});
export type GameSystem = z.infer<typeof GameSystemSchema>;

export const ChatLogSchema = z.object({
  world: z.string().nullable().default(null),
  /** Absent in logs from modules before 0.5.0. */
  system: GameSystemSchema.nullable().default(null),
  exportedAt: z.number().optional(),
  messages: z.array(ChatMessageSchema).default([]),
  combats: z.array(CombatSchema).default([]),
});
export type ChatLog = z.infer<typeof ChatLogSchema>;

/** Roster pushed from Foundry: each user and their assigned character. */
/**
 * The bridge client's confirmation that a summary or story journal entry now exists in Foundry
 * (module 0.7.0+), sent after it created or updated the entry itself or through the GM's client.
 */
export const JournalAckSchema = z.object({
  kind: z.enum(["summary", "story"]),
  /** The JournalEntry's id in the world. */
  journalId: z.string().min(1).max(64),
  name: z.string().min(1).max(300),
  world: z.string().max(200).nullable().optional(),
});
export type JournalAck = z.infer<typeof JournalAckSchema>;

/** A Foundry actor as the module reports it (foundry-module/scripts/actors.js). */
export const RosterActorSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().nullable().default(null),
  /** The portrait as Foundry stores it: a path in its data folder, or a URL (module 0.10.0+). */
  img: z.string().max(2000).nullable().default(null),
  // Player characters and NPCs only, read from the sheet.
  /** Class(es) and total level. */
  classes: z.array(z.object({ name: z.string(), level: z.number().nullable().default(null) })).default([]),
  level: z.number().nullable().default(null),
  /** Free text as written on the sheet (e.g. "5 ft. 10 in.", "180 lbs."). */
  race: z.string().nullable().default(null),
  gender: z.string().nullable().default(null),
  age: z.string().nullable().default(null),
  height: z.string().nullable().default(null),
  weight: z.string().nullable().default(null),
  hpMax: z.number().nullable().default(null),
  /** The sheet's biography as plain text, paragraphs kept, GM secrets left out (module 0.10.0+). */
  biography: z.string().max(50_000).nullable().default(null),
});
export type RosterActor = z.infer<typeof RosterActorSchema>;

/**
 * An actor in a session's actors.json: the report, plus the portrait file saved beside it
 * (`avatars/<actor id>.<ext>`, relative to the folder actors.json is in), once it has been uploaded.
 */
export const SessionActorSchema = RosterActorSchema.extend({ avatar: z.string().nullable().default(null) });
export type SessionActor = z.infer<typeof SessionActorSchema>;

/** A portrait the module uploads for a session (POST /sessions/:id/avatars/:actorId). */
export const AvatarUploadSchema = z.object({
  /** The actor's `img` this was read from; ignored if the actor's portrait has changed since. */
  img: z.string().min(1).max(2000),
  type: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/svg+xml"]),
  /** The file, base64-encoded. */
  data: z.string().min(1),
});
export type AvatarUpload = z.infer<typeof AvatarUploadSchema>;

const worldNames = z.array(z.string().max(200)).max(5000);
export const RosterPayloadSchema = z.object({
  vocabulary: z.object({ scenes: worldNames, items: worldNames, spells: worldNames, journals: worldNames }).optional(),
  world: z.string().nullable().default(null),
  /** The world's title (game.world.title, module 0.7.1+): the campaign's name in the Console. */
  worldTitle: z.string().max(300).nullable().optional(),
  users: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      isGM: z.boolean().default(false),
      discordId: z.string().nullable().default(null),
      character: z
        .object({ id: z.string(), name: z.string(), img: z.string().nullable().default(null) })
        .nullable()
        .default(null),
    }),
  ),
  actors: z.array(RosterActorSchema).default([]),
  /** Also save the actors as this session's copy (sent at session start and stop). */
  sessionId: z.string().optional(),
});
export type RosterPayload = z.infer<typeof RosterPayloadSchema>;
