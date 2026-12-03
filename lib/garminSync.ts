import { getSupabase } from "./supabase";
import { garminConfigured, garminGet, etDate } from "./garmin";

// Nightly Garmin enrichment. Strava stays the source of logged workouts;
// this attaches Garmin's own numbers (training load, training effect,
// Body Battery cost, VO2max, time in zones) to the matching log entry as one
// "Garmin #<activityId>: ..." line in notes. The id in that line is the
// dedupe marker, so re-runs never append twice. A Garmin activity with no
// matching log entry a day later is added as its own row (source "garmin").

type GarminActivity = {
  activityId: number;
  activityName?: string;
  startTimeLocal?: string;
  startTimeGMT?: string;
  activityType?: { typeKey?: string };
  distance?: number;
  duration?: number;
  movingDuration?: number;
  averageHR?: number;
  activityTrainingLoad?: number;
  aerobicTrainingEffect?: number;
  anaerobicTrainingEffect?: number;
  trainingEffectLabel?: string;
  differenceBodyBattery?: number;
  vO2MaxValue?: number;
  totalSets?: number;
  totalReps?: number;
  hrTimeInZone_1?: number;
  hrTimeInZone_2?: number;
  hrTimeInZone_3?: number;
  hrTimeInZone_4?: number;
  hrTimeInZone_5?: number;
};

type WorkoutRow = {
  id: string;
  date: string;
  type: string;
  duration_min: number | null;
  notes: string | null;
  source: string;
};

export function garminType(typeKey: string | undefined): string {
  const t = (typeKey ?? "").toLowerCase();
  if (t.includes("run")) return "run";
  if (t.includes("cycl") || t.includes("biking") || t.includes("ride")) return "ride";
  if (t.includes("swim")) return "swim";
  if (t.includes("strength")) return "lift";
  if (t.includes("yoga") || t.includes("pilates")) return "yoga";
  if (t.includes("hik") || t.includes("walk")) return "hike";
  return "other";
}

export function garminLine(a: GarminActivity): string {
  const parts: string[] = [];
  if (a.activityTrainingLoad) parts.push(`load ${Math.round(a.activityTrainingLoad)}`);
  if (a.aerobicTrainingEffect != null) parts.push(`aerobic TE ${a.aerobicTrainingEffect.toFixed(1)}`);
  if (a.anaerobicTrainingEffect != null) parts.push(`anaerobic TE ${a.anaerobicTrainingEffect.toFixed(1)}`);
  if (a.trainingEffectLabel) parts.push(a.trainingEffectLabel.toLowerCase().replace(/_/g, " "));
  if (a.differenceBodyBattery != null)
    parts.push(`Body Battery ${a.differenceBodyBattery > 0 ? "+" : ""}${a.differenceBodyBattery}`);
  if (a.vO2MaxValue) parts.push(`VO2max ${Math.round(a.vO2MaxValue)}`);
  const z = [a.hrTimeInZone_1, a.hrTimeInZone_2, a.hrTimeInZone_3, a.hrTimeInZone_4, a.hrTimeInZone_5].map(
    (x) => x ?? 0
  );
  const total = z.reduce((s, x) => s + x, 0);
  if (total > 60) {
    parts.push(`Garmin zones ${z.map((x, i) => `Z${i + 1} ${Math.round((x / total) * 100)}%`).join(" ")}`);
  }
  if (a.totalSets) {
    parts.push(
      `watch auto-counted ${a.totalSets} sets / ${a.totalReps ?? "?"} reps (no weights recorded; not a lifting log)`
    );
  }
  return `Garmin #${a.activityId}: ${parts.length ? parts.join(", ") : "recorded on watch"}.`;
}

export type GarminSyncResult = {
  ok: boolean;
  reason?: string;
  window?: string;
  fetched: number;
  enriched: string[];
  inserted: string[];
  alreadyDone: number;
  skipped: string[];
};

export async function enrichFromGarmin(days = 5, dry = false): Promise<GarminSyncResult> {
  const empty: GarminSyncResult = { ok: false, fetched: 0, enriched: [], inserted: [], alreadyDone: 0, skipped: [] };
  if (!garminConfigured()) return { ...empty, reason: "Garmin key not set" };

  const windowStart = etDate(-days);
  const today = etDate();

  // Page through the activity list (newest first) back to the window start.
  const activities: GarminActivity[] = [];
  for (let page = 0; page < 8; page++) {
    const r = await garminGet("/activitylist-service/activities/search/activities", {
      start: page * 50,
      limit: 50,
      startDate: windowStart,
      endDate: today,
    });
    if (r.status < 200 || r.status >= 300) {
      if (page === 0) return { ...empty, reason: `Garmin HTTP ${r.status}${r.detail ? `: ${r.detail}` : ""}` };
      break;
    }
    const batch = Array.isArray(r.data) ? (r.data as GarminActivity[]) : [];
    activities.push(...batch);
    if (batch.length < 50) break;
  }

  const supabase = getSupabase();
  const { data: rows, error } = await supabase
    .from("workouts")
    .select("id,date,type,duration_min,notes,source")
    .gte("date", windowStart)
    .lte("date", today)
    .limit(2000);
  if (error) return { ...empty, reason: error.message };
  const workouts = (rows ?? []) as WorkoutRow[];
  // rows inserted in this run also count as candidates for later activities
  const result: GarminSyncResult = {
    ok: true,
    window: `${windowStart}..${today}`,
    fetched: activities.length,
    enriched: [],
    inserted: [],
    alreadyDone: 0,
    skipped: [],
  };

  for (const a of activities) {
    const date = (a.startTimeLocal ?? "").slice(0, 10);
    const label = `${date} ${a.activityType?.typeKey ?? "?"} #${a.activityId}`;
    if (!date || date < windowStart) continue;
    const durSec = a.duration ?? 0;
    // A watch left running (one 48-hour "strength" session exists) has no usable numbers.
    if (durSec > 6 * 3600 || durSec < 180) {
      result.skipped.push(`${label}: duration ${Math.round(durSec / 60)} min out of range`);
      continue;
    }
    const marker = `Garmin #${a.activityId}`;
    if (workouts.some((w) => (w.notes ?? "").includes(marker))) {
      result.alreadyDone++;
      continue;
    }
    const type = garminType(a.activityType?.typeKey);
    const gMin = Math.round(durSec / 60);
    const gMovMin = Math.round((a.movingDuration ?? durSec) / 60);
    const sameDay = workouts.filter((w) => w.date === date && w.type === type);
    const matches = sameDay.filter(
      (w) =>
        w.duration_min == null ||
        Math.min(Math.abs(Number(w.duration_min) - gMin), Math.abs(Number(w.duration_min) - gMovMin)) <= 8
    );
    const line = garminLine(a);

    if (matches.length > 0) {
      for (const w of matches) {
        const notes = w.notes ? `${w.notes}\n${line}` : line;
        if (!dry) {
          const { error: upErr } = await supabase.from("workouts").update({ notes }).eq("id", w.id);
          if (upErr) {
            result.skipped.push(`${label}: update failed (${upErr.message})`);
            continue;
          }
        }
        w.notes = notes;
        result.enriched.push(`${label} -> ${w.source} log entry`);
      }
      continue;
    }

    // No log entry. Give Strava a day to deliver it before adding our own row.
    const startMs = a.startTimeGMT ? Date.parse(a.startTimeGMT.replace(" ", "T") + "Z") : Date.parse(date);
    if (Date.now() - startMs < 24 * 3600 * 1000) {
      result.skipped.push(`${label}: no log entry yet, waiting a day for Strava`);
      continue;
    }
    if (sameDay.length > 0) {
      // Same day and type exists but durations disagree: likely the same
      // session logged by hand with a different length. Attach rather than duplicate.
      const w = sameDay[0];
      const notes = w.notes ? `${w.notes}\n${line}` : line;
      if (!dry) await supabase.from("workouts").update({ notes }).eq("id", w.id);
      w.notes = notes;
      result.enriched.push(`${label} -> ${w.source} log entry (duration differs: log ${w.duration_min} min, watch ${gMin} min)`);
      continue;
    }
    const row = {
      date,
      type,
      name: a.activityName ?? "Garmin activity",
      duration_min: gMovMin || gMin,
      distance_km: a.distance ? Math.round((a.distance / 1000) * 100) / 100 : null,
      avg_hr: a.averageHR ?? null,
      notes: line,
      source: "garmin",
    };
    if (!dry) {
      const { data: ins, error: insErr } = await supabase.from("workouts").insert(row).select("id").single();
      if (insErr) {
        result.skipped.push(`${label}: insert failed (${insErr.message})`);
        continue;
      }
      workouts.push({ id: ins.id, date, type, duration_min: row.duration_min, notes: line, source: "garmin" });
    } else {
      workouts.push({ id: "dry", date, type, duration_min: row.duration_min, notes: line, source: "garmin" });
    }
    result.inserted.push(`${label} (${row.name}, ${row.duration_min} min)`);
  }
  return result;
}
