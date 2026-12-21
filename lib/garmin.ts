// Garmin Connect Personal API (launched Oct 2026): read-only access to his own
// Garmin data with a self-issued key. Key -> 24h bearer token -> GET requests.
// Docs: https://developer.garmin.com/gc-developer-program/personal/personal-api/
// Endpoints mirror Garmin's official client (garmin/connect-personal-api-python).
const BASE = process.env.GARMIN_API_BASE ?? "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";

let cached: { token: string; exp: number; key: string } | null = null;

export function garminConfigured(): boolean {
  return !!process.env.GARMIN_PERSONAL_API_KEY;
}

function jwtExp(token: string): number {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString()
    );
    return typeof payload.exp === "number" ? payload.exp * 1000 : Date.now() + 3600_000;
  } catch {
    return Date.now() + 3600_000;
  }
}

type TokenResult = { ok: true; token: string } | { ok: false; status: number; detail: string };

async function getToken(force = false): Promise<TokenResult> {
  const key = process.env.GARMIN_PERSONAL_API_KEY?.trim();
  if (!key) return { ok: false, status: 0, detail: "GARMIN_PERSONAL_API_KEY is not set" };
  // reuse while more than an hour of validity remains
  if (!force && cached && cached.key === key && cached.exp - Date.now() > 3600_000) {
    return { ok: true, token: cached.token };
  }
  try {
    const res = await fetch(BASE + TOKEN_PATH, {
      method: "POST",
      headers: { Authorization: `ApiKey ${key}` },
      cache: "no-store",
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, detail: text.slice(0, 200) };
    let token = "";
    try {
      const j = JSON.parse(text);
      token = j.access_token ?? j.accessToken ?? j.token ?? "";
    } catch {
      token = text.trim().replace(/^"|"$/g, "");
    }
    if (!token) return { ok: false, status: res.status, detail: "token response had no access token" };
    cached = { token, exp: jwtExp(token), key };
    return { ok: true, token };
  } catch (e) {
    return { ok: false, status: -1, detail: String(e).slice(0, 200) };
  }
}

export type GarminResponse = { status: number; data: unknown; detail?: string };

export async function garminGet(
  path: string,
  params: Record<string, string | number | undefined> = {}
): Promise<GarminResponse> {
  let t = await getToken();
  if (!t.ok) return { status: t.status, data: null, detail: `token: ${t.detail}` };
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  const url = BASE + path + (qs ? `?${qs}` : "");
  const call = (token: string) =>
    fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  try {
    let res = await call(t.token);
    if (res.status === 401) {
      // token revoked early: mint a fresh one once
      t = await getToken(true);
      if (!t.ok) return { status: t.status, data: null, detail: `token: ${t.detail}` };
      res = await call(t.token);
    }
    const text = await res.text();
    if (!res.ok) return { status: res.status, data: null, detail: text.slice(0, 200) };
    if (!text) return { status: res.status, data: null };
    try {
      return { status: res.status, data: JSON.parse(text) };
    } catch {
      return { status: res.status, data: text.slice(0, 2000) };
    }
  } catch (e) {
    return { status: -1, data: null, detail: String(e).slice(0, 200) };
  }
}

export function etDate(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

export const GARMIN_DATASETS = [
  "sleep",
  "hrv",
  "body_battery",
  "daily_summary",
  "stress",
  "heart_rate_zones",
  "weight",
  "activities",
  "activity",
  "activity_workouts",
] as const;
export type GarminDataset = (typeof GARMIN_DATASETS)[number];

export async function garminDataset(
  dataset: GarminDataset,
  opts: { start?: string; end?: string; activityId?: string | number } = {}
): Promise<GarminResponse> {
  const end = opts.end || etDate();
  const start = opts.start || end;
  switch (dataset) {
    case "sleep":
      return start === end
        ? garminGet("/sleep-service/sleep/dailySleep", { date: end })
        : garminGet("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: start, endDate: end });
    case "hrv":
      return garminGet(`/hrv-service/hrv/daily/${start}/${end}`);
    case "body_battery":
      return garminGet("/wellness-service/wellness/bodyBattery/reports/daily", { startDate: start, endDate: end });
    case "daily_summary":
      return garminGet("/usersummary-service/v2/dailysummaries", { startDate: start, endDate: end });
    case "stress":
      return garminGet(`/usersummary-service/stats/stress/daily/${start}/${end}`);
    case "heart_rate_zones":
      return garminGet("/biometric-service/heartRateZones/v2");
    case "weight":
      return garminGet(`/weight-service/weight/range/${start}/${end}`, { includeAll: "true" });
    case "activities":
      return garminGet("/activitylist-service/activities/search/activities", {
        start: 0,
        limit: 20,
        startDate: opts.start,
        endDate: opts.end,
      });
    case "activity":
      if (!opts.activityId) return { status: 0, data: null, detail: "activity_id required" };
      return garminGet(`/activity-service/activity/${opts.activityId}`);
    case "activity_workouts":
      if (!opts.activityId) return { status: 0, data: null, detail: "activity_id required" };
      return garminGet(`/activity-service/activity/${opts.activityId}/workouts`);
  }
}

// Garmin payloads are verbose. Drop nulls/empties, round floats, cap long
// arrays, so a response fits in a tool result without losing the signal.
export function compact(v: unknown, depth = 0): unknown {
  if (v === null || v === undefined || v === "") return undefined;
  if (typeof v === "number") return Number.isInteger(v) ? v : Math.round(v * 100) / 100;
  if (Array.isArray(v)) {
    const cap = depth === 0 ? 40 : 25;
    const items = v.slice(0, cap).map((x) => compact(x, depth + 1)).filter((x) => x !== undefined);
    if (items.length === 0) return undefined;
    if (v.length > cap) items.push(`…${v.length - cap} more`);
    return items;
  }
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const c = compact(val, depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return v;
}

// Coach-facing text for the get_garmin tool.
export async function describeGarmin(
  dataset: GarminDataset,
  opts: { start?: string; end?: string; activityId?: string | number }
): Promise<string> {
  if (!garminConfigured())
    return "Garmin is not connected yet (no personal API key on the server). Say so plainly; use Strava-synced logs and Oura instead.";
  const r = await garminDataset(dataset, opts);
  if (r.status === 401 || r.status === 403)
    return `Garmin rejected the request (HTTP ${r.status}): the personal API key has likely expired or been deleted. Tell Laurence it needs renewing in Garmin Connect settings.`;
  if (r.status < 200 || r.status >= 300)
    return `Garmin request failed (HTTP ${r.status}${r.detail ? `: ${r.detail}` : ""}). Say the data is unavailable right now; do not guess numbers.`;
  const body = compact(r.data);
  if (body === undefined) return `Garmin returned no ${dataset} data for that range (watch may not have synced).`;
  const json = JSON.stringify(body);
  return `Garmin ${dataset} (raw, metric units - convert to US units when you report):\n${json.slice(0, 9000)}${json.length > 9000 ? "\n…truncated; narrow the date range for the rest." : ""}`;
}

// Compact morning context for the readiness check.
export async function garminMorning(): Promise<string | null> {
  if (!garminConfigured()) return null;
  const today = etDate();
  const [sleep, hrv, bb] = await Promise.all([
    garminDataset("sleep", { end: today }),
    garminDataset("hrv", { start: etDate(-6), end: today }),
    garminDataset("body_battery", { start: today, end: today }),
  ]);
  const parts: string[] = [];
  const add = (label: string, r: GarminResponse, cap: number) => {
    if (r.status >= 200 && r.status < 300) {
      const c = compact(r.data);
      if (c !== undefined) parts.push(`${label}: ${JSON.stringify(c).slice(0, cap)}`);
    }
  };
  // The sleep endpoint answers with an all-empty record when the watch was
  // not worn; that is not data.
  const sleepData = sleep.data as { sleepTimeSeconds?: number | null } | null;
  if (sleepData?.sleepTimeSeconds) add("sleep last night", sleep, 1800);
  add("HRV last 7 days", hrv, 1200);
  if (parts.length) add("body battery today", bb, 700);
  return parts.length ? parts.join("\n") : null;
}
