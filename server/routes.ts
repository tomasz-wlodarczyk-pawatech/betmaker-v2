import type { Express, Request, Response } from "express";
import { createServer, type Server } from "http";
import { z } from "zod";
import axios from "axios";

import {
  generateBetslipSchema,
  generateBookingCodeSchema,
  betMakerGenerateSchema,
  betMakerCountSchema,
  betMakerLegOptionsSchema,
  availableFiltersSchema,
  switchSelectionSchema,
  savedBetslipsPreferenceSchema,
  type BetMakerLegOptions,
} from "@shared/schema";
import {
  generateBetslip,
  describeInfeasibility,
  findReplacementSelection,
  filterEvents,
  countEventsWithPicks,
} from "./services/betslipService";
import { applyLegOptions } from "./services/betmakerLegOptions";
import { cachedByBrand } from "./services/eventsCache";
import type { Event, BetSlipResult } from "@/types";
import {
  getAllEvents,
  getCategories,
  getPreferences,
  setPreferences,
  getSelectionDetails,
} from "./services/pawagate";
import {
  getPreprodEvents,
  getPreprodSelectionDetails,
} from "./services/preprodSportsbook";
import type { SelectionDetails } from "./services/sportsbookPrices";

// Build the league filter list from the football categories catalogue. The
// upstream nests competitions as `withRegions[].regions[].competitions[]`; we
// flatten each into the same `"<sport> - <region> - <competition>"` string the
// events carry in their `competition` field, so the selection still matches when
// the generator filters popular events. The `preferred` flag marks a competition
// as a popular league. `regionSlugs` maps each region's display name to its
// upstream slug so the client can resolve a country flag from it.
function extractLeaguesFromCategories(raw: unknown): {
  leagues: string[];
  popularLeagues: string[];
  regionSlugs: Record<string, string>;
} {
  const withRegions = (raw as { withRegions?: any[] })?.withRegions;
  if (!Array.isArray(withRegions)) {
    return { leagues: [], popularLeagues: [], regionSlugs: {} };
  }

  const leagueSet = new Set<string>();
  const popularSet = new Set<string>();
  const regionSlugs: Record<string, string> = {};

  for (const entry of withRegions) {
    const sport = entry?.category?.name;
    if (typeof sport !== "string") continue;
    for (const regionEntry of entry?.regions ?? []) {
      const region = regionEntry?.region?.name;
      if (typeof region !== "string") continue;
      const slug = regionEntry?.region?.slug;
      if (typeof slug === "string" && !(region in regionSlugs)) {
        regionSlugs[region] = slug;
      }
      for (const compEntry of regionEntry?.competitions ?? []) {
        const competition = compEntry?.competition;
        const name = competition?.name;
        if (typeof name !== "string") continue;
        const raw = `${sport} - ${region} - ${name}`;
        leagueSet.add(raw);
        if (competition?.preferred === true) {
          popularSet.add(raw);
        }
      }
    }
  }

  return {
    leagues: Array.from(leagueSet).sort(),
    popularLeagues: Array.from(popularSet).sort(),
    regionSlugs,
  };
}

// List of supported country codes
const SUPPORTED_COUNTRIES = [
  "ao",
  "bj",
  "bw",
  "cd",
  "cf",
  "cg",
  "ci",
  "cm",
  "ga",
  "gh",
  "ke",
  "lr",
  "ls",
  "mw",
  "mz",
  "ng",
  "rw",
  "sl",
  "sn",
  "tz",
  "ug",
  "zm",
  "zw",
];

// Pull the lobby session token out of the Authorization header. The token
// (`sid`) is passed to the miniapp by the App Lobby only when the user is
// logged in; the client forwards it here so this proxy can authenticate the
// preference calls upstream.
// Language for BetMaker names: the body's `language`, else the frontend's usual
// `X-Pawa-Language` header. Only plain codes ("en", "fr", "pt-BR") are passed
// upstream; anything else falls back to the sportsbook's default.
function getBetMakerLanguage(
  req: Request,
  bodyLanguage?: string,
): string | undefined {
  const language = bodyLanguage ?? req.get("x-pawa-language");
  return language && /^[a-z]{2,3}([-_][a-z0-9]{2,4})?$/i.test(language)
    ? language
    : undefined;
}

function getBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return null;
  const token = auth.slice("Bearer ".length).trim();
  return token || null;
}

// Get country code from request or default to 'gh'
function getCountryCode(req: Request): string | null {
  const countryCode = req.params.country?.toLowerCase();

  if (!countryCode) {
    return null;
  }

  if (!SUPPORTED_COUNTRIES.includes(countryCode)) {
    return null;
  }

  return countryCode;
}

// Leg Options with every option on its default ("Any" / no restriction).
const DEFAULT_LEG_OPTIONS: BetMakerLegOptions = betMakerLegOptionsSchema.parse(
  {},
);

/**
 * Build one BetMaker slip from `events`.
 *
 * With Leg Options (v2.1) only popular (hot) picks are used, as the spec
 * requires, so the slip comes from the same pool the match count counts. The
 * generator's best-effort result may land outside the 15% tolerance; the
 * frontend then shows "the closest we could get".
 *
 * Without Leg Options this is the original Home widget behaviour: hot picks
 * first, widening to every selection only when the hot pool can't reach the
 * target (e.g. very high odds on a quiet day). A hot slip only counts if its
 * total is in range.
 */
async function pickBetMakerSlip(
  events: Event[],
  targetOdds: number,
  legOptions: BetMakerLegOptions | undefined,
): Promise<BetSlipResult | null> {
  if (legOptions) {
    return generateBetslip(events, targetOdds, 0.15, {
      selectionMode: "hot",
      minLegOdds: legOptions.legOdds?.min,
      maxLegOdds: legOptions.legOdds?.max,
    });
  }

  const hot = await generateBetslip(events, targetOdds, 0.15, {
    selectionMode: "hot",
  });
  const hotInRange =
    hot !== null && Math.abs(hot.totalOdds - targetOdds) <= targetOdds * 0.15;
  return hotInRange
    ? hot
    : ((await generateBetslip(events, targetOdds, 0.15, {
        selectionMode: "all",
      })) ?? hot);
}

export async function registerRoutes(app: Express): Promise<Server> {
  // The BetMaker card in the main sportsbook frontend calls /api/betmaker/*
  // cross-origin from every brand domain, so these routes answer CORS
  // themselves. They're read-only and take no credentials, so a wildcard
  // origin exposes nothing a plain curl couldn't already fetch. Helmet's
  // default same-origin CORP is relaxed for the same reason.
  app.use("/api/betmaker", (req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Pawa-Language",
      "Access-Control-Max-Age": "86400",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    next();
  });

  // BetMaker (BP-45192): build a betslip close to `targetOdds` for the main
  // sportsbook frontend. Returns the numeric selection IDs so the frontend can
  // load them straight into its own betslip (loadExternalSelectionsThunk) with
  // live prices, rather than trusting the odds snapshot from here. Those IDs
  // must exist in the sportsbook the calling frontend runs against, so the
  // `source` decides which environment the events and selection details
  // (cashout flag, translated names) come from.
  //
  // v2.1 adds optional Leg Options and the events already on the betslip.
  // Without them the request and response stay as before (only the events are
  // now cached for a minute), so the live Home widget keeps working until it
  // sends them.
  const betMakerGenerate =
    (source: {
      loadEvents: (brandIdentifier: string) => Promise<Event[]>;
      loadSelectionDetails: (
        brandIdentifier: string,
        selectionIds: string[],
        language?: string,
      ) => Promise<Map<string, SelectionDetails>>;
    }) =>
    async (req: Request, res: Response) => {
      try {
        const {
          targetOdds,
          brandIdentifier,
          language,
          legOptions,
          betslipEventIds,
        } = betMakerGenerateSchema.parse(req.body);

        const allEvents = await source.loadEvents(brandIdentifier);
        const events = legOptions
          ? applyLegOptions(allEvents, legOptions, brandIdentifier)
          : allEvents;

        // Spec v2.1 step 4: new legs avoid matches already on the betslip. If
        // that lands more than 2% off the target, try again allowing them and
        // keep whichever slip is closer.
        const onBetslip = new Set(betslipEventIds);
        const gap = (slip: BetSlipResult) =>
          Math.abs(slip.totalOdds - targetOdds) / targetOdds;
        let betslip = await pickBetMakerSlip(
          onBetslip.size > 0
            ? events.filter((e) => !onBetslip.has(String(e.event_id)))
            : events,
          targetOdds,
          legOptions,
        );
        if (onBetslip.size > 0 && (betslip === null || gap(betslip) > 0.02)) {
          const reusing = await pickBetMakerSlip(events, targetOdds, legOptions);
          if (reusing && (betslip === null || gap(reusing) < gap(betslip))) {
            betslip = reusing;
          }
        }

        if (!betslip) {
          return res
            .status(404)
            .json({ message: "No suitable betslip found for the target odds" });
        }

        // The frontend shows the cashout labels on the pre-bet coupon from
        // `additionalInfo.cashoutable` and `additionalInfo.inplayBooked` (the
        // "No in-play cashout" badge), and market/selection names in the
        // user's language. A failed lookup only loses those, so it falls back
        // to "not cashoutable" and the feed's English names instead of
        // failing the slip.
        const details = await source
          .loadSelectionDetails(
            brandIdentifier,
            betslip.selections.map((s) => s.id),
            getBetMakerLanguage(req, language),
          )
          .catch((err) => {
            console.error("Error fetching BetMaker selection details:", err);
            return new Map<string, SelectionDetails>();
          });

        return res.json({
          totalOdds: Math.round(betslip.totalOdds * 100) / 100,
          selectionIds: betslip.selections.map((s) => Number(s.id)),
          selections: betslip.selections.map((s) => {
            const detail = details.get(s.id);
            return {
              ...s,
              marketName: detail?.marketName ?? s.marketName,
              selectionName: detail?.selectionName ?? s.selectionName,
              additionalInfo: {
                cashoutable: detail?.cashoutable ?? false,
                inplayBooked: detail?.inplayBooked ?? false,
              },
            };
          }),
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return res
            .status(400)
            .json({ message: "Invalid input", errors: error.errors });
        }
        console.error("Error generating BetMaker betslip:", error);
        res.status(500).json({ message: "Failed to generate betslip" });
      }
    };

  // BetMaker v2.1: the live "N matches available" count above the Generate
  // button. Counts upcoming matches with at least one popular pick inside the
  // Leg Options, including matches already on the betslip (they can still be
  // used). Same pool as generate with Leg Options, so a count above zero means
  // generate has something to build from.
  const betMakerCount =
    (loadEvents: (brandIdentifier: string) => Promise<Event[]>) =>
    async (req: Request, res: Response) => {
      try {
        const { brandIdentifier, legOptions } = betMakerCountSchema.parse(
          req.body,
        );
        const options = legOptions ?? DEFAULT_LEG_OPTIONS;
        const events = applyLegOptions(
          await loadEvents(brandIdentifier),
          options,
          brandIdentifier,
        );
        return res.json({
          matches: countEventsWithPicks(events, {
            selectionMode: "hot",
            minLegOdds: options.legOdds?.min,
            maxLegOdds: options.legOdds?.max,
          }),
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return res
            .status(400)
            .json({ message: "Invalid input", errors: error.errors });
        }
        console.error("Error counting BetMaker matches:", error);
        res.status(500).json({ message: "Failed to count matches" });
      }
    };

  // The count runs on every Leg Options change, so events are cached per brand
  // for a minute. Generate shares the cache, so the count and the slip are
  // built from the same events.
  const EVENTS_CACHE_MS = 60_000;

  // Staging: events from the MiniApps gateway (`MINIAPP_ENV`).
  const loadStagingEvents = cachedByBrand(async (brandIdentifier) => {
    const raw = (await getAllEvents(brandIdentifier)) as
      | unknown[]
      | { status?: string; data?: unknown[] };

    return (
      Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { data?: unknown[] })?.data)
          ? (raw as { data: unknown[] }).data
          : []
    ) as Event[];
  }, EVENTS_CACHE_MS);

  app.post(
    "/api/betmaker/generate",
    betMakerGenerate({
      loadEvents: loadStagingEvents,
      loadSelectionDetails: getSelectionDetails,
    }),
  );
  app.post("/api/betmaker/count", betMakerCount(loadStagingEvents));

  // Preprod: events straight from the preprod sportsbook (football, 1X2 only).
  const loadPreprodEvents = cachedByBrand(getPreprodEvents, EVENTS_CACHE_MS);

  app.post(
    "/api/betmaker/preprod/generate",
    betMakerGenerate({
      loadEvents: loadPreprodEvents,
      loadSelectionDetails: getPreprodSelectionDetails,
    }),
  );
  app.post("/api/betmaker/preprod/count", betMakerCount(loadPreprodEvents));

  // Proxy endpoint for fetching country data

  // Country-specific API endpoint to generate a betslip
  app.post("/api/:country/betslip/generate", async (req, res) => {
    try {
      const countryCode = getCountryCode(req);

      if (!countryCode) {
        return res.status(400).json({
          message:
            "Invalid country code. Supported countries: " +
            SUPPORTED_COUNTRIES.join(", "),
        });
      }

      const {
        targetOdds,
        brandIdentifier,
        selectionMode,
        minSelections,
        maxSelections,
        minLegOdds,
        maxLegOdds,
        timeRange,
        selectedLeagues,
        selectedMarkets,
      } = generateBetslipSchema.parse(req.body);

      const raw = (await getAllEvents(brandIdentifier)) as
        | unknown[]
        | { status?: string; data?: unknown[] };

      const allEvents: any[] = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { data?: unknown[] })?.data)
          ? ((raw as { data: unknown[] }).data as any[])
          : [];

      const events = filterEvents(allEvents, {
        selectedLeagues,
        selectedMarkets,
        timeRange,
      });

      const generateOptions = {
        selectionMode,
        minSelections,
        maxSelections,
        minLegOdds,
        maxLegOdds,
      };

      const betslip = await generateBetslip(
        events,
        targetOdds,
        0.15,
        generateOptions,
      );

      if (!betslip) {
        // Ship the reason with the 404 so the client can explain the dead end
        // (e.g. "only 7 hot matches start today, max total 40.0") instead of the
        // generic no-match copy. Wording lives client-side.
        return res.status(404).json({
          message: "No suitable betslip found for the target odds",
          diagnostics: describeInfeasibility(
            events,
            targetOdds,
            0.15,
            generateOptions,
          ),
        });
      }

      res.json(betslip);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ message: "Invalid input", errors: error.errors });
      }
      console.error("Error generating betslip:", error);
      res.status(500).json({ message: "Failed to generate betslip" });
    }
  });

  // Country-specific API endpoint to generate BetPawa booking code
  app.post("/api/:country/booking/generate", async (req, res) => {
    try {
      const countryCode = getCountryCode(req);

      if (!countryCode) {
        return res.status(400).json({
          message:
            "Invalid country code. Supported countries: " +
            SUPPORTED_COUNTRIES.join(", "),
        });
      }

      const { selectionIds, brandIdentifier } = generateBookingCodeSchema.parse(
        req.body,
      );

      const pawagateBase =
        process.env.PAWAGATE_BASE_URL || "https://miniapps.betpawa.com";
      const miniappEnv = process.env.MINIAPP_ENV || "production";
      const appOrigin = process.env.APP_ORIGIN || "";

      const responseDomain = await axios.get(
        `${pawagateBase}/api/brand/v1/countries/betpawa`,
        {
          headers: {
            "Content-Type": "application/json",
            "x-miniapp-env": miniappEnv,
            "x-pawa-brand": brandIdentifier,
            ...(appOrigin ? { Origin: appOrigin } : {}),
          },
        },
      );

      const domainData = responseDomain.data.find(
        (e: any) => e.brandIdentifier === brandIdentifier,
      )?.rootDomain;

      const response = await axios.post(
        `${pawagateBase}/api/sportsbook/v3/booking-number`,
        {
          selections: {
            selections: selectionIds.map((id) => ({
              type: "SINGLE",
              selections: [Number(id)],
            })),
          },
        },
        {
          headers: {
            "Content-Type": "application/json",
            "x-miniapp-env": miniappEnv,
            "x-pawa-brand": brandIdentifier,
            "x-pawa-language": "en",
            ...(appOrigin ? { Origin: appOrigin } : {}),
          },
        },
      );

      return res.json({
        bookingCode: response.data.code,
        domain: domainData
          ? `https://${domainData}`
          : "http://gh.staging.betpawa.local:3000",
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ message: "Invalid input", errors: error.errors });
      }

      console.error("Error generating booking code:", error);

      if (axios.isAxiosError(error)) {
        const status = error.response?.status || 500;
        const message =
          error.response?.data?.message ||
          error.message ||
          "Failed to generate booking code";
        return res.status(status).json({ message });
      }

      res.status(500).json({ message: "Failed to generate booking code" });
    }
  });

  // Country-specific API endpoint to swap a single leg of a betslip
  app.post("/api/:country/selection/switch", async (req, res) => {
    try {
      const countryCode = getCountryCode(req);

      if (!countryCode) {
        return res.status(400).json({
          message:
            "Invalid country code. Supported countries: " +
            SUPPORTED_COUNTRIES.join(", "),
        });
      }

      const {
        brandIdentifier,
        currentSelectionId,
        excludeEventIds,
        selectionMode,
        targetOdds,
        currentTotalOdds,
        replacedSelectionOdds,
        timeRange,
        selectedLeagues,
        selectedMarkets,
        minLegOdds,
        maxLegOdds,
      } = switchSelectionSchema.parse(req.body);

      const raw = (await getAllEvents(brandIdentifier)) as
        | unknown[]
        | { status?: string; data?: unknown[] };

      const allEvents: any[] = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { data?: unknown[] })?.data)
          ? ((raw as { data: unknown[] }).data as any[])
          : [];

      const events = filterEvents(allEvents, {
        selectedLeagues,
        selectedMarkets,
        timeRange,
      });

      const selection = findReplacementSelection(events, {
        excludeEventIds,
        currentSelectionId,
        replacedSelectionOdds,
        targetOdds,
        currentTotalOdds,
        selectionMode,
        minLegOdds,
        maxLegOdds,
      });

      // No replacement is an expected soft outcome (e.g. every fresh event is
      // already in the slip), so return 200 with a null selection rather than
      // an error the client would surface as a failure.
      return res.json({ selection });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ message: "Invalid input", errors: error.errors });
      }
      console.error("Error switching selection:", error);
      res.status(500).json({ message: "Failed to switch selection" });
    }
  });

  app.post("/api/:country/filters/available", async (req, res) => {
    try {
      const countryCode = getCountryCode(req);

      if (!countryCode) {
        return res.status(400).json({
          message:
            "Invalid country code. Supported countries: " +
            SUPPORTED_COUNTRIES.join(", "),
        });
      }

      const { brandIdentifier } = availableFiltersSchema.parse(req.body);

      // Leagues AND markets are derived from `events/all` — the same source the
      // generator builds from — so every league/market the filter offers is one
      // the generator can actually produce (no "select Australia → 404"). The
      // categories catalogue is only used to enrich those leagues: it marks
      // which are `preferred` (popular) and maps each region to a slug for the
      // flag. The categories call is non-fatal — if it fails the panel still
      // works, just without the popular flag / region slugs.
      const [rawEvents, rawCategories] = await Promise.all([
        getAllEvents(brandIdentifier),
        getCategories(brandIdentifier).catch((err) => {
          console.error("Error fetching categories:", err);
          return null;
        }),
      ]);

      const events: any[] = Array.isArray(rawEvents)
        ? rawEvents
        : Array.isArray((rawEvents as { data?: unknown[] })?.data)
          ? ((rawEvents as { data: unknown[] }).data as any[])
          : [];

      const marketSet = new Set<string>();
      const eventLeagueSet = new Set<string>();
      for (const ev of events) {
        if (typeof ev?.competition === "string") {
          eventLeagueSet.add(ev.competition);
        }
        if (Array.isArray(ev?.markets)) {
          for (const m of ev.markets) {
            if (typeof m?.name === "string") marketSet.add(m.name);
          }
        }
      }

      // Leagues = exactly the competitions present in events/all.
      const leagues = Array.from(eventLeagueSet).sort();
      // Keep only the catalogue's popular flags that survive in the event set,
      // so we never flag a league the generator can't build from.
      const catalogue = extractLeaguesFromCategories(rawCategories);
      const popularLeagues = catalogue.popularLeagues.filter((l) =>
        eventLeagueSet.has(l),
      );
      const regionSlugs = catalogue.regionSlugs;

      return res.json({
        leagues,
        popularLeagues,
        regionSlugs,
        markets: Array.from(marketSet).sort(),
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ message: "Invalid input", errors: error.errors });
      }

      console.error("Error fetching filters:", error);
      res.status(500).json({ message: "Failed to fetch filters" });
    }
  });

  // Read the user's saved betslips from their miniapp preferences. Requires a
  // logged-in session token (forwarded as a Bearer header by the client).
  app.get("/api/:country/preferences/betslips", async (req, res) => {
    try {
      const countryCode = getCountryCode(req);

      if (!countryCode) {
        return res.status(400).json({
          message:
            "Invalid country code. Supported countries: " +
            SUPPORTED_COUNTRIES.join(", "),
        });
      }

      const token = getBearerToken(req);
      if (!token) {
        return res.status(401).json({ message: "Not authenticated" });
      }

      const brand =
        typeof req.query.brand === "string" ? req.query.brand : undefined;

      const prefs = await getPreferences(token, brand);
      const savedBetslips = Array.isArray(prefs.savedBetslips)
        ? prefs.savedBetslips
        : [];

      return res.json({ savedBetslips });
    } catch (error) {
      const upstream = error as { status?: number; body?: string };
      console.error(
        "Error fetching saved betslips from preferences:",
        upstream?.status,
        upstream?.body,
        error,
      );
      return res.status(502).json({
        message: "Failed to load saved betslips",
        upstreamStatus: upstream?.status ?? null,
        upstreamBody:
          typeof upstream?.body === "string"
            ? upstream.body.slice(0, 500)
            : undefined,
      });
    }
  });

  // Persist the user's saved betslips to their miniapp preferences. POST on the
  // gateway overwrites the whole preference document, so we read it first and
  // merge the new `savedBetslips` array in, preserving any other keys.
  app.put("/api/:country/preferences/betslips", async (req, res) => {
    try {
      const countryCode = getCountryCode(req);

      if (!countryCode) {
        return res.status(400).json({
          message:
            "Invalid country code. Supported countries: " +
            SUPPORTED_COUNTRIES.join(", "),
        });
      }

      const token = getBearerToken(req);
      if (!token) {
        return res.status(401).json({ message: "Not authenticated" });
      }

      const { savedBetslips, brandIdentifier } =
        savedBetslipsPreferenceSchema.parse(req.body);

      const prefs = await getPreferences(token, brandIdentifier);
      await setPreferences(
        token,
        { ...prefs, savedBetslips },
        brandIdentifier,
      );

      return res.json({ savedBetslips });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .status(400)
          .json({ message: "Invalid input", errors: error.errors });
      }
      const upstream = error as { status?: number; body?: string };
      console.error(
        "Error saving betslips to preferences:",
        upstream?.status,
        upstream?.body,
        error,
      );
      return res.status(502).json({
        message: "Failed to save betslips",
        upstreamStatus: upstream?.status ?? null,
        upstreamBody:
          typeof upstream?.body === "string"
            ? upstream.body.slice(0, 500)
            : undefined,
      });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
