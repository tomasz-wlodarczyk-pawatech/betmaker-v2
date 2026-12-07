import type { Event } from "@/types";
import type {
  BetMakerLeague,
  BetMakerLegOptions,
  BetMakerMarket,
} from "@shared/schema";

// Maps the BetMaker v2.1 Leg Options keys onto the `events/all` feed. The feed
// names a competition "<sport> - <region> - <competition>" and a market
// "<name> | <period>", so every key below is a list of those exact strings.

const HOUR = 3_600_000;

const KICK_OFF_WINDOW_MS: Record<
  Exclude<BetMakerLegOptions["kickOff"], "any">,
  number
> = {
  "3h": 3 * HOUR,
  "12h": 12 * HOUR,
  "24h": 24 * HOUR,
  "3d": 72 * HOUR,
};

const SPORT_NAME = {
  football: "Football",
  basketball: "Basketball",
} as const;

// The football names were checked against `events/all` on staging (UG). The
// feed has no basketball yet, so the NBA and EuroLeague names are a best guess
// to confirm once basketball events arrive.
const LEAGUE_COMPETITIONS: Record<Exclude<BetMakerLeague, "local">, string[]> =
  {
    "premier-league": ["Football - England - Premier League"],
    laliga: ["Football - Spain - LaLiga"],
    "serie-a": ["Football - Italy - Serie A"],
    bundesliga: ["Football - Germany - Bundesliga"],
    "ligue-1": ["Football - France - Ligue 1"],
    ucl: ["Football - International - UEFA Champions League"],
    nba: ["Basketball - USA - NBA"],
    euroleague: ["Basketball - International - Euroleague"],
  };

// "The local league" depends on the brand. Only Uganda is launching, so only
// Uganda is mapped; for any other brand `local` matches nothing.
const LOCAL_LEAGUE_BY_BRAND: Record<string, string[]> = {
  "betpawa-uganda": ["Football - Uganda - Premier League"],
};

interface MarketRule {
  market: (marketName: string) => boolean;
  selection?: (selectionName: string) => boolean;
}

const named =
  (expected: string) =>
  (marketName: string): boolean =>
    marketName.trim() === expected;

// 1X2, Over/Under, Both Teams To Score and Double Chance are the feed's names.
// The feed carries no 1UP or 2UP markets today, so those two match on a name
// prefix and will need checking once the markets appear.
const MARKET_RULES: Record<BetMakerMarket, MarketRule> = {
  "1X2": { market: named("1X2 | Full Time") },
  TOTAL_GOALS: {
    market: named("Over/Under | Full Time"),
    // The spec offers only the 1.5, 2.5 and 3.5 lines; the feed has 0.5 to 5.5.
    selection: (name) => /^(over|under) [123]\.5$/i.test(name.trim()),
  },
  GG_NG: { market: named("Both Teams To Score | Full Time") },
  "1UP": { market: (name) => /^1\s?up\b/i.test(name.trim()) },
  "2UP": { market: (name) => /^2\s?up\b/i.test(name.trim()) },
  DC: { market: named("Double Chance | Full Time") },
};

function sportOf(competition: string): string {
  return competition.split(" - ")[0]?.trim() ?? "";
}

function competitionsFor(
  leagues: BetMakerLeague[],
  brandIdentifier: string,
): Set<string> {
  const names = new Set<string>();
  for (const league of leagues) {
    const list =
      league === "local"
        ? (LOCAL_LEAGUE_BY_BRAND[brandIdentifier] ?? [])
        : LEAGUE_COMPETITIONS[league];
    list.forEach((name) => names.add(name));
  }
  return names;
}

/**
 * Narrow the feed to the player's Leg Options: kick-off window, sports, leagues
 * and markets. Odds per leg are applied later by the generator, which already
 * takes `minLegOdds`/`maxLegOdds`. Never mutates the input, so it is safe on
 * cached events.
 *
 * Markets are football markets (spec: "All market pills are football
 * markets"), so a market choice narrows football events only and leaves
 * basketball events as they are.
 */
export function applyLegOptions(
  events: Event[],
  legOptions: BetMakerLegOptions,
  brandIdentifier: string,
  now: number = Date.now(),
): Event[] {
  const { kickOff, sports, leagues, markets } = legOptions;

  let result = events;

  if (kickOff !== "any") {
    const cutoff = now + KICK_OFF_WINDOW_MS[kickOff];
    // Unparseable start times are kept, as in the miniapp's own time filter.
    result = result.filter((e) => {
      const t = Date.parse(e?.start_time ?? "");
      return Number.isNaN(t) || t <= cutoff;
    });
  }

  if (sports.length > 0) {
    const sportNames = new Set<string>(sports.map((s) => SPORT_NAME[s]));
    result = result.filter((e) => sportNames.has(sportOf(e?.competition ?? "")));
  }

  if (leagues.length > 0) {
    const allowed = competitionsFor(leagues, brandIdentifier);
    result = result.filter((e) => allowed.has(e?.competition));
  }

  if (markets.length > 0) {
    const rules = markets.map((m) => MARKET_RULES[m]);
    result = result
      .map((e) => {
        if (sportOf(e?.competition ?? "") !== SPORT_NAME.football) return e;
        const kept = (Array.isArray(e?.markets) ? e.markets : [])
          .map((market) => {
            const matching = rules.filter((r) => r.market(market.name ?? ""));
            if (matching.length === 0) return null;
            // A rule without a selection filter keeps the whole market.
            if (matching.some((r) => !r.selection)) return market;
            const selections = market.selections.filter((s) =>
              matching.some((r) => r.selection!(s.name ?? "")),
            );
            return selections.length > 0 ? { ...market, selections } : null;
          })
          .filter((m): m is NonNullable<typeof m> => m !== null);
        return kept.length > 0 ? { ...e, markets: kept } : null;
      })
      .filter((e): e is Event => e !== null);
  }

  return result;
}
