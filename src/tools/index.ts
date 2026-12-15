import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SCOPES } from "../config/okta.js";
import { ergast, fail, ok, openf1 } from "../lib/http.js";
import { simulateUndercut } from "./undercut.js";

/** Required scope per tool; enforced at the HTTP layer (403 insufficient_scope). */
export const TOOL_SCOPES: Record<string, string> = {
  get_session_overview: SCOPES.read,
  get_race_control_feed: SCOPES.read,
  get_driver_telemetry: SCOPES.telemetry,
  simulate_undercut_window: SCOPES.strategy,
};

const sessionKey = z
  .union([z.literal("latest"), z.number().int().positive()])
  .default("latest")
  .describe("OpenF1 session_key, or 'latest'");
const driverNumber = z.number().int().min(1).max(99).describe("Car number, e.g. 1, 44, 16");

const last = <T>(a: T[]) => (a.length ? a[a.length - 1] : undefined);

export function createPitwallServer(): McpServer {
  const server = new McpServer({ name: "pitwall-mcp", version: "1.0.0" });

  server.registerTool(
    "get_session_overview",
    {
      description: "Session info, circuit details and weather for an F1 session (OpenF1 + Jolpica Ergast).",
      inputSchema: { session_key: sessionKey },
    },
    async ({ session_key }) => {
      try {
        const sessions = await openf1("/sessions", { session_key });
        const session = sessions[0];
        if (!session) return fail(new Error(`No session found for session_key=${session_key}`));
        const weather = await openf1("/weather", { session_key: session.session_key });
        let circuit: unknown = null;
        try {
          const c = await ergast(`/${session.year}/circuits.json`, { limit: 100 });
          const list: any[] = c?.MRData?.CircuitTable?.Circuits ?? [];
          const needle = String(session.location ?? session.circuit_short_name ?? "").toLowerCase();
          circuit =
            list.find((x) => x.Location?.locality?.toLowerCase() === needle) ??
            list.find((x) => x.circuitName?.toLowerCase().includes(String(session.circuit_short_name ?? "").toLowerCase())) ??
            null;
        } catch {
          circuit = null; // circuit enrichment is best-effort
        }
        return ok({
          session,
          circuit,
          weather: { latest: last(weather) ?? null, samples: weather.length },
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_driver_telemetry",
    {
      description: "Lap times, sector splits, tyre compounds and pit stops for a driver in a session (OpenF1).",
      inputSchema: {
        session_key: sessionKey,
        driver_number: driverNumber,
        max_laps: z.number().int().min(1).max(100).default(30).describe("Return the most recent N laps"),
      },
    },
    async ({ session_key, driver_number, max_laps }) => {
      try {
        const q = { session_key, driver_number };
        // Sequential on purpose: OpenF1 rate-limits bursts (HTTP 429).
        const laps = await openf1("/laps", q);
        const stints = await openf1("/stints", q);
        const pits = await openf1("/pit", q);
        const recent = laps.slice(-max_laps).map((l: any) => ({
          lap: l.lap_number,
          lap_time_s: l.lap_duration,
          sector_1_s: l.duration_sector_1,
          sector_2_s: l.duration_sector_2,
          sector_3_s: l.duration_sector_3,
          pit_out_lap: l.is_pit_out_lap,
        }));
        const valid = laps.map((l: any) => l.lap_duration).filter((t: unknown): t is number => typeof t === "number");
        return ok({
          session_key,
          driver_number,
          total_laps: laps.length,
          best_lap_s: valid.length ? Math.min(...valid) : null,
          laps: recent,
          stints: stints.map((s: any) => ({
            stint: s.stint_number,
            compound: s.compound,
            lap_start: s.lap_start,
            lap_end: s.lap_end,
            tyre_age_at_start: s.tyre_age_at_start,
          })),
          pit_stops: pits.map((p: any) => ({ lap: p.lap_number, pit_duration_s: p.pit_duration, date: p.date })),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_race_control_feed",
    {
      description: "Race control messages: flags, Safety Car/VSC, track limits, penalties (OpenF1).",
      inputSchema: {
        session_key: sessionKey,
        category: z.enum(["Flag", "SafetyCar", "Drs", "CarEvent", "Other"]).optional(),
        driver_number: driverNumber.optional(),
        limit: z.number().int().min(1).max(200).default(50),
      },
    },
    async ({ session_key, category, driver_number, limit }) => {
      try {
        const msgs = await openf1("/race_control", { session_key, category, driver_number });
        return ok({ session_key, count: msgs.length, messages: msgs.slice(-limit).reverse() });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "simulate_undercut_window",
    {
      description:
        "Undercut vs overcut pit-window calculator with a pit wall radio recommendation. Optionally auto-fills the gap from OpenF1 intervals.",
      inputSchema: {
        gap_to_rival_s: z.number().min(0).max(120).optional().describe("Gap behind the rival; auto-filled from OpenF1 if session_key + driver_number given"),
        session_key: z.union([z.literal("latest"), z.number().int().positive()]).optional(),
        driver_number: driverNumber.optional().describe("Attacking car (used for gap auto-fill)"),
        pit_loss_s: z.number().min(5).max(60).default(22),
        fresh_tyre_advantage_s: z.number().min(0).max(5).default(1.0),
        tyre_deg_per_lap_s: z.number().min(0).max(1).default(0.08),
        rival_tyre_age_laps: z.number().int().min(0).max(70).default(15),
        outlap_penalty_s: z.number().min(0).max(10).default(1.5),
        rival_response_laps: z.number().int().min(1).max(10).default(2),
        traffic_penalty_s: z.number().min(0).max(10).default(0),
      },
    },
    async (args) => {
      try {
        let gap = args.gap_to_rival_s;
        let gapSource = "input";
        if (gap === undefined) {
          if (args.session_key === undefined || args.driver_number === undefined) {
            return fail(new Error("Provide gap_to_rival_s, or both session_key and driver_number to auto-fill it"));
          }
          const iv = await openf1("/intervals", { session_key: args.session_key, driver_number: args.driver_number });
          const v = last(iv)?.interval;
          if (typeof v !== "number") return fail(new Error("No numeric interval available from OpenF1; pass gap_to_rival_s"));
          gap = v;
          gapSource = "openf1_intervals";
        }
        const { session_key: _s, driver_number: _d, gap_to_rival_s: _g, ...rest } = args;
        const result = simulateUndercut({ ...rest, gap_to_rival_s: gap });
        return ok({ gap_to_rival_s: gap, gap_source: gapSource, inputs: rest, ...result });
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
