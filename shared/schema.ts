import {
  pgTable,
  text,
  serial,
  integer,
  boolean,
  numeric,
  timestamp,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Define the Betslip table
export const betslips = pgTable("betslips", {
  id: serial("id").primaryKey(),
  targetOdds: numeric("target_odds").notNull(),
  actualOdds: numeric("actual_odds").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Define the Selection table
export const selections = pgTable("selections", {
  id: serial("id").primaryKey(),
  betslipId: integer("betslip_id")
    .notNull()
    .references(() => betslips.id),
  selectionId: text("selection_id").notNull(),
  eventId: text("event_id").notNull(),
  eventName: text("event_name").notNull(),
  competition: text("competition").notNull(),
  marketName: text("market_name").notNull(),
  selectionName: text("selection_name").notNull(),
  odds: numeric("odds").notNull(),
  startTime: timestamp("start_time").notNull(),
});

// Zod schemas for validation
export const insertBetslipSchema = createInsertSchema(betslips).pick({
  targetOdds: true,
  actualOdds: true,
});

export const insertSelectionSchema = createInsertSchema(selections).pick({
  betslipId: true,
  selectionId: true,
  eventId: true,
  eventName: true,
  competition: true,
  marketName: true,
  selectionName: true,
  odds: true,
  startTime: true,
});

// Types for use in the app
export type InsertBetslip = z.infer<typeof insertBetslipSchema>;
export type InsertSelection = z.infer<typeof insertSelectionSchema>;
export type Betslip = typeof betslips.$inferSelect;
export type Selection = typeof selections.$inferSelect;

// Additional types for the API
export const generateBetslipSchema = z.object({
  targetOdds: z.number().min(2).max(1000),
  brandIdentifier: z.string(),
  timeRange: z
    .enum(["whenever", "today", "3h", "48h", "72h"])
    .optional()
    .default("whenever"),
  selectionMode: z.enum(["all", "hot", "fav"]).optional().default("all"),
  minSelections: z.number().int().min(1).optional(),
  maxSelections: z.number().int().min(1).optional(),
  minLegOdds: z.number().positive().optional(),
  maxLegOdds: z.number().positive().optional(),
  randomMode: z.boolean().optional().default(false),
  // Generate only from these leagues/markets; an empty array means no restriction.
  selectedLeagues: z.array(z.string()).optional().default([]),
  selectedMarkets: z.array(z.string()).optional().default([]),
});

export const generateBookingCodeSchema = z.object({
  selectionIds: z.array(z.string()),
  brandIdentifier: z.string()
});

// BetMaker v2.1 Leg Options, sent by the main sportsbook frontend. Values are
// stable keys, not upstream names: the server maps them onto the feed
// (`server/services/betmakerLegOptions.ts`), so a renamed market or league
// upstream never changes the contract. Empty lists mean "no restriction".
export const betMakerKickOffSchema = z.enum(["any", "3h", "12h", "24h", "3d"]);
export const betMakerSportSchema = z.enum(["football", "basketball"]);
export const betMakerLeagueSchema = z.enum([
  "local",
  "premier-league",
  "laliga",
  "serie-a",
  "bundesliga",
  "ligue-1",
  "ucl",
  "nba",
  "euroleague",
]);
export const betMakerMarketSchema = z.enum([
  "1X2",
  "TOTAL_GOALS",
  "GG_NG",
  "1UP",
  "2UP",
  "DC",
]);

export const betMakerLegOptionsSchema = z.object({
  kickOff: betMakerKickOffSchema.optional().default("any"),
  sports: z.array(betMakerSportSchema).optional().default([]),
  leagues: z.array(betMakerLeagueSchema).optional().default([]),
  markets: z.array(betMakerMarketSchema).optional().default([]),
  // Odds per leg, both ends inclusive. Omitted means "Any".
  legOdds: z
    .object({
      min: z.number().positive().optional(),
      max: z.number().positive().optional(),
    })
    .refine((r) => r.min == null || r.max == null || r.min <= r.max, {
      message: "legOdds.min must not exceed legOdds.max",
    })
    .optional(),
});

// Public BetMaker endpoint called by the main sportsbook frontend (not this
// miniapp). The odds bounds mirror the v2.1 spec (1.20 to 100,000) so both
// sides reject the same input. Every field after `language` is optional: a
// request without them is handled like the original Home widget call.
export const betMakerGenerateSchema = z.object({
  targetOdds: z.number().min(1.2).max(100000),
  brandIdentifier: z.string().min(1),
  // Language code for market/selection names (e.g. "en", "fr", "sw"). Also
  // accepted as the `X-Pawa-Language` header; defaults to the brand's own.
  language: z.string().optional(),
  legOptions: betMakerLegOptionsSchema.optional(),
  // Events already on the player's betslip. New legs avoid them where possible.
  betslipEventIds: z
    .array(z.union([z.string(), z.number()]))
    .optional()
    .default([])
    .transform((ids) => ids.map(String)),
});

// Live "N matches available" count above the Generate button.
export const betMakerCountSchema = z.object({
  brandIdentifier: z.string().min(1),
  legOptions: betMakerLegOptionsSchema.optional(),
});

export const timeRangeSchema = z.enum([
  "whenever",
  "today",
  "3h",
  "48h",
  "72h",
]);

export const availableFiltersSchema = z.object({
  brandIdentifier: z.string(),
  timeRange: timeRangeSchema.default("whenever"),
});

// Saved betslips persisted to the user's miniapp preferences. The slips are
// stored opaquely (the gateway keeps the whole preference document as JSON), so
// they're validated loosely here — the client `SavedBetslip` shape is the real
// source of truth and the server only forwards the array.
export const savedBetslipsPreferenceSchema = z.object({
  brandIdentifier: z.string(),
  savedBetslips: z.array(z.unknown()),
});

// Swap a single leg of an already-generated betslip. `selectionMode` is kept as
// a loose string (the embedder may send values like "popular") and normalised
// server-side to hot-vs-all. `excludeEventIds` are the events already in the
// slip, so the replacement always comes from a fresh event (unrelated to the
// league/market selection below).
export const switchSelectionSchema = z.object({
  brandIdentifier: z.string(),
  currentSelectionId: z.string(),
  excludeEventIds: z.array(z.string()).optional().default([]),
  timeRange: timeRangeSchema.optional().default("whenever"),
  selectionMode: z.string().optional().default("all"),
  targetOdds: z.number(),
  currentTotalOdds: z.number(),
  replacedSelectionOdds: z.number(),
  // Keep the replacement within the same selected leagues/markets as the slip.
  selectedLeagues: z.array(z.string()).optional().default([]),
  selectedMarkets: z.array(z.string()).optional().default([]),
  minLegOdds: z.number().positive().optional(),
  maxLegOdds: z.number().positive().optional(),
});

/**
 * Why a generate request couldn't produce a betslip. The first four are cases we
 * can name from the candidate pool alone; `no-combination` is the catch-all for
 * "the target sits inside what the pool can reach, but no actual subset landed in
 * the window" (including the search timing out), and keeps the generic message.
 */
export type InfeasibilityReason =
  | "no-selections"
  | "not-enough-events"
  | "target-too-high"
  | "target-too-low"
  | "no-combination";

/** Diagnostics returned alongside the 404 from `/betslip/generate`. */
export interface BetslipDiagnostics {
  reason: InfeasibilityReason;
  /** Legs the filters leave to build from — at most one per event. */
  availableLegs: number;
  /** Highest total odds those legs can reach, honouring Max Legs. */
  maxReachableOdds?: number;
  /** Lowest total odds they can reach, honouring Min Legs. */
  minReachableOdds?: number;
  /** Legs the request demands at minimum (Min Legs), when that's the blocker. */
  requiredLegs?: number;
}

export type GenerateBetslipRequest = z.infer<typeof generateBetslipSchema>;
export type GenerateBookingCodeRequest = z.infer<
  typeof generateBookingCodeSchema
>;
export type BetMakerGenerateRequest = z.infer<typeof betMakerGenerateSchema>;
export type BetMakerCountRequest = z.infer<typeof betMakerCountSchema>;
export type BetMakerLegOptions = z.infer<typeof betMakerLegOptionsSchema>;
export type BetMakerLeague = z.infer<typeof betMakerLeagueSchema>;
export type BetMakerMarket = z.infer<typeof betMakerMarketSchema>;
export type AvailableFiltersRequest = z.infer<typeof availableFiltersSchema>;
export type SavedBetslipsPreferenceRequest = z.infer<
  typeof savedBetslipsPreferenceSchema
>;
export type SwitchSelectionRequest = z.infer<typeof switchSelectionSchema>;
export type TimeRange = z.infer<typeof timeRangeSchema>;
