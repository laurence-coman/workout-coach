import { NextResponse } from "next/server";
import { garminConfigured, garminDataset, etDate } from "@/lib/garmin";

export const dynamic = "force-dynamic";

// Status check: is the key set, does it exchange for a token, and do the
// main datasets answer. Reports HTTP statuses and field names only.
export async function GET() {
  if (!garminConfigured()) {
    return NextResponse.json({ connected: false, reason: "GARMIN_PERSONAL_API_KEY not set" });
  }
  const today = etDate();
  const probes = {
    daily_summary: await garminDataset("daily_summary", { start: today, end: today }),
    sleep: await garminDataset("sleep", { end: today }),
    hrv: await garminDataset("hrv", { start: etDate(-2), end: today }),
    activities: await garminDataset("activities", { start: etDate(-7), end: today }),
  };
  const shape = (d: unknown): unknown =>
    Array.isArray(d)
      ? { array: d.length, item: d[0] && typeof d[0] === "object" ? Object.keys(d[0] as object).slice(0, 40) : typeof d[0] }
      : d && typeof d === "object"
        ? Object.keys(d as object).slice(0, 40)
        : typeof d;
  const out: Record<string, unknown> = {};
  for (const [k, r] of Object.entries(probes)) {
    out[k] = { status: r.status, detail: r.detail, shape: shape(r.data) };
  }
  const ok = Object.values(probes).some((r) => r.status >= 200 && r.status < 300);
  return NextResponse.json({ connected: ok, probes: out });
}
