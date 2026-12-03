import { NextResponse } from "next/server";
import { enrichFromGarmin } from "@/lib/garminSync";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Attach Garmin's numbers to logged workouts. ?days=N sets the look-back
// (default 5, max 200), ?dry=1 reports what would change without writing.
async function run(req: Request) {
  const url = new URL(req.url);
  const days = Math.min(200, Math.max(1, Number(url.searchParams.get("days") ?? 5) || 5));
  const dry = url.searchParams.get("dry") === "1";
  const result = await enrichFromGarmin(days, dry);
  return NextResponse.json({ dry, ...result }, { status: result.ok ? 200 : 502 });
}

export async function GET(req: Request) {
  return run(req);
}
export async function POST(req: Request) {
  return run(req);
}
