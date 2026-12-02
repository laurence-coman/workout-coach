import Anthropic from "@anthropic-ai/sdk";
import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { waitUntil } from "@vercel/functions";
import { ouraSnapshot, describeSnapshot } from "@/lib/oura";
import { describeGarmin, GARMIN_DATASETS, type GarminDataset } from "@/lib/garmin";
import { buildSystemBlocks } from "@/lib/prompt";

export const maxDuration = 300;

const tools: Anthropic.Tool[] = [
  {
    name: "log_workout",
    description:
      "Save a completed workout to the log. Use when the user reports a workout they did. Never log planned-only sessions.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD" },
        type: {
          type: "string",
          description: "run, ride, lift, swim, yoga, hike, other",
        },
        name: { type: "string", description: "Short name, e.g. 'Tempo run'" },
        duration_min: { type: "number" },
        distance_km: { type: "number" },
        avg_hr: { type: "number" },
        effort: { type: "number", description: "RPE 1-10" },
        notes: {
          type: "string",
          description:
            "Exercise order, sets/reps/loads, pain, RIR, key observations",
        },
      },
      required: ["date", "type"],
    },
  },
  {
    name: "update_workout",
    description:
      "Update fields on an existing logged workout. Use when the user corrects an entry (wrong date, load, distance, notes). Never create a duplicate for a correction.",
    input_schema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Workout id from the [id:...] tag in RECENT WORKOUTS",
        },
        date: { type: "string", description: "YYYY-MM-DD" },
        type: { type: "string" },
        name: { type: "string" },
        duration_min: { type: "number" },
        distance_km: { type: "number" },
        avg_hr: { type: "number" },
        effort: { type: "number" },
        notes: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_workout",
    description:
      "Delete a logged workout entry. Only when the user explicitly asks to remove it (e.g. a duplicate). Confirm first if ambiguous.",
    input_schema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Workout id from the [id:...] tag in RECENT WORKOUTS",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "save_coach_note",
    description:
      "Replace the saved coaching notes with an updated version. Use for durable facts learned in conversation (injuries, PRs, preferences, constraints, benchmarks). Always pass the FULL revised notes text, not just the addition.",
    input_schema: {
      type: "object",
      properties: {
        coach_notes: { type: "string", description: "Full revised notes" },
      },
      required: ["coach_notes"],
    },
  },
  {
    name: "publish_plan",
    description:
      "Publish the finalized session plan to the Workout tab for gym-floor execution. Use when the user locks in a plan ('lock it in', 'publish', 'good to go'). Replaces any currently active plan.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "e.g. 'Lower Strength B'" },
        date: { type: "string", description: "YYYY-MM-DD the session is for" },
        type: { type: "string", description: "lift | run | swim | ride | other" },
        purpose: { type: "string", description: "One-line session purpose" },
        est_minutes: { type: "number" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              prescription: {
                type: "string",
                description:
                  "Complete line: sets x reps @ load, rest, RIR - executable without follow-ups",
              },
              cues: { type: "string" },
              tag: { type: "string", description: "Evidence tag, e.g. NSCA" },
            },
            required: ["name", "prescription"],
          },
        },
      },
      required: ["title", "date", "items"],
    },
  },
  {
    name: "manage_goal",
    description:
      "Add, update, or change the status of a training goal. Only use when the user explicitly asks or clearly confirms a goal change.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", description: "add | update | achieve | drop" },
        id: { type: "string", description: "Goal id (required for update/achieve/drop)" },
        title: { type: "string" },
        target: { type: "string", description: "Measurable target" },
        deadline: { type: "string", description: "YYYY-MM-DD" },
      },
      required: ["action"],
    },
  },
  {
    name: "get_readiness",
    description:
      "Fetch today's LIVE Oura readiness and sleep scores. Use whenever the athlete asks about recovery, sleep, readiness, or 'how am I looking today', and before adjusting today's plan for recovery reasons. Never quote Oura numbers from memory - always call this.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_garmin",
    description:
      "Read his Garmin Connect data live (official Personal API, read-only). Datasets: sleep (stages, score), hrv (nightly HRV + baseline status), body_battery, daily_summary (resting HR, steps, stress, intensity minutes), stress, heart_rate_zones, weight, activities (recent list with ids), activity (one activity's full detail by activity_id), activity_workouts (sets, reps and weights recorded on the watch for a strength activity). Use it for recovery questions, to fill in sets he logged on the watch, and to check what he actually did. Dates are YYYY-MM-DD; omit them for today. Never quote Garmin numbers from memory.",
    input_schema: {
      type: "object",
      properties: {
        dataset: { type: "string", enum: [...GARMIN_DATASETS] },
        start_date: { type: "string", description: "YYYY-MM-DD, optional" },
        end_date: { type: "string", description: "YYYY-MM-DD, optional" },
        activity_id: { type: "string", description: "Required for activity and activity_workouts" },
      },
      required: ["dataset"],
    },
  },
  {
    name: "manage_guardrail",
    description:
      "Add or deactivate a hard training rule. Only use when the user explicitly asks.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", description: "add | deactivate" },
        id: { type: "string", description: "Guardrail id (required for deactivate)" },
        rule: { type: "string" },
        category: {
          type: "string",
          description: "injury | programming | logging | nutrition | general",
        },
      },
      required: ["action"],
    },
  },
];

async function runTool(name: string, input: Record<string, unknown>) {
  const supabase = getSupabase();

  if (name === "log_workout") {
    const { error } = await supabase
      .from("workouts")
      .insert({ ...input, source: "manual" });
    return error ? `Error: ${error.message}` : "Workout logged.";
  }

  if (name === "update_workout") {
    const updates: Record<string, unknown> = {};
    for (const key of ["date", "type", "name", "duration_min", "distance_km", "avg_hr", "effort", "notes"]) {
      if (input[key] !== undefined) updates[key] = input[key];
    }
    const { error } = await supabase
      .from("workouts")
      .update(updates)
      .eq("id", input.id);
    return error ? `Error: ${error.message}` : "Workout updated.";
  }

  if (name === "delete_workout") {
    const { error } = await supabase
      .from("workouts")
      .delete()
      .eq("id", input.id);
    return error ? `Error: ${error.message}` : "Workout deleted.";
  }

  if (name === "save_coach_note") {
    const { error } = await supabase
      .from("profile")
      .update({
        coach_notes: input.coach_notes,
        updated_at: new Date().toISOString(),
      })
      .eq("id", 1);
    return error ? `Error: ${error.message}` : "Notes saved.";
  }

  if (name === "publish_plan") {
    await supabase.from("plans").update({ status: "replaced" }).eq("status", "active");
    const { error } = await supabase.from("plans").insert({
      title: input.title,
      date: input.date,
      type: input.type ?? "lift",
      purpose: input.purpose ?? null,
      est_minutes: input.est_minutes ?? null,
      items: input.items,
    });
    return error ? `Error: ${error.message}` : "Plan published to the Workout tab.";
  }

  if (name === "manage_goal") {
    const action = input.action as string;
    if (action === "add") {
      const { error } = await supabase.from("goals").insert({
        title: input.title,
        target: input.target ?? null,
        deadline: input.deadline ?? null,
      });
      return error ? `Error: ${error.message}` : "Goal added.";
    }
    if (!input.id) {
      // Try to find by title so the model doesn't need ids
      const { data } = await supabase
        .from("goals")
        .select("id")
        .ilike("title", `%${input.title ?? ""}%`)
        .limit(1);
      if (data?.[0]) input.id = data[0].id;
      else return "Error: goal not found; ask the user to edit it in Settings.";
    }
    const updates: Record<string, unknown> = {};
    if (action === "achieve") updates.status = "achieved";
    if (action === "drop") updates.status = "dropped";
    if (action === "update") {
      for (const key of ["title", "target", "deadline"]) {
        if (input[key] !== undefined) updates[key] = input[key];
      }
    }
    const { error } = await supabase.from("goals").update(updates).eq("id", input.id);
    return error ? `Error: ${error.message}` : `Goal ${action}d.`;
  }

  if (name === "manage_guardrail") {
    const action = input.action as string;
    if (action === "add") {
      const { error } = await supabase.from("guardrails").insert({
        rule: input.rule,
        category: input.category ?? "general",
      });
      return error ? `Error: ${error.message}` : "Guardrail added.";
    }
    if (!input.id) {
      const { data } = await supabase
        .from("guardrails")
        .select("id")
        .ilike("rule", `%${input.rule ?? ""}%`)
        .limit(1);
      if (data?.[0]) input.id = data[0].id;
      else return "Error: guardrail not found; ask the user to edit it in Settings.";
    }
    const { error } = await supabase
      .from("guardrails")
      .update({ active: false })
      .eq("id", input.id);
    return error ? `Error: ${error.message}` : "Guardrail deactivated.";
  }

  if (name === "get_garmin") {
    return describeGarmin(input.dataset as GarminDataset, {
      start: input.start_date as string | undefined,
      end: input.end_date as string | undefined,
      activityId: input.activity_id as string | undefined,
    });
  }

  if (name === "get_readiness") {
    return describeSnapshot(await ouraSnapshot());
  }

  return "Unknown tool.";
}

const TOOL_LABELS: Record<string, string> = {
  log_workout: "Logged workout",
  publish_plan: "Published to Workout tab",
  update_workout: "Updated workout",
  delete_workout: "Deleted workout",
  save_coach_note: "Updated memory",
  manage_goal: "Updated goals",
  manage_guardrail: "Updated guardrails",
  get_readiness: "Checked Oura",
  get_garmin: "Checked Garmin",
};

export async function POST(req: Request) {
  const { message, session_id } = await req.json();
  if (!message || typeof message !== "string") {
    return NextResponse.json({ error: "message required" }, { status: 400 });
  }
  if (!session_id || typeof session_id !== "string") {
    return NextResponse.json({ error: "session_id required" }, { status: 400 });
  }

  // "deep:" prefix routes this turn to the heavyweight model with a
  // larger reasoning budget - for planning questions that deserve it.
  const deep = /^deep:/i.test(message.trim());
  const userMessage = deep ? message.trim().replace(/^deep:\s*/i, "") : message;

  const supabase = getSupabase();
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // Load this conversation's history for context
  const { data: history } = await supabase
    .from("messages")
    .select("role,content")
    .eq("session_id", session_id)
    .order("created_at", { ascending: false })
    .limit(20);

  const messages: Anthropic.MessageParam[] = [
    ...(history ?? [])
      .reverse()
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
    { role: "user", content: userMessage },
  ];

  await supabase
    .from("messages")
    .insert({ role: "user", content: userMessage, session_id });

  // First message of a conversation becomes its title
  await supabase
    .from("sessions")
    .update({ title: userMessage.slice(0, 64) })
    .eq("id", session_id)
    .is("title", null);

  const blocks = await buildSystemBlocks();
  // Static rules + evidence library are cached at the API (90% input
  // discount on cache hits); only the small dynamic block bills fresh.
  const system = [
    {
      type: "text",
      text: blocks.staticPart,
      cache_control: { type: "ephemeral" },
    },
    { type: "text", text: blocks.dynamicPart },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ] as any;

  // Stream NDJSON: {t:"d",v:delta} text chunks, {t:"tool",v:label} tool events,
  // {t:"end"} when complete. The full reply is persisted server-side at the end.
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // Pin the function's lifetime to the generation, not the client's
      // connection: if he backgrounds the app or navigates away, the reply
      // still finishes and lands in the database for pickup on return.
      let settle: () => void = () => {};
      waitUntil(new Promise<void>((res) => (settle = res)));
      // Never let a dead client connection abort generation - the reply
      // must reach the database even if the phone backgrounded the tab.
      const push = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        } catch {
          /* client gone; keep generating and persist at the end */
        }
      };
      // Heartbeat every 8s: silence longer than that means the socket died,
      // not that the coach is still thinking.
      const heartbeat = setInterval(() => push({ t: "hb" }), 8000);
      const savedParts: string[] = [];
      try {
        // Agentic loop: keep going while Claude wants to use tools
        for (let turn = 0; turn < 5; turn++) {
          const runner = anthropic.messages.stream({
            // Opus with bounded thinking on every reply; "deep:" raises the
            // reasoning budget further for big planning questions.
            // Everyday chat: Opus 5.5 at medium effort (per Laurence, Oct 18).
            // deep: turns raise effort to high.
            model: "claude-opus-5-5",
            max_tokens: deep ? 20000 : 12000,
            // SDK types lag the API: spread the new thinking controls past TS.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ...({ thinking: { type: "adaptive" }, output_config: { effort: deep ? "high" : "medium" } } as any),
            system,
            // Server-side web search runs inside the API call itself
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            tools: [...tools, { type: "web_search_20250305", name: "web_search", max_uses: 3 } as any],
            messages,
          });
          runner.on("text", (delta) => push({ t: "d", v: delta }));
          runner.on("streamEvent", (e) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const ev = e as any;
            if (ev.type === "content_block_start" && ev.content_block?.type === "server_tool_use")
              push({ t: "tool", v: "Searching the web" });
          });
          const response = await runner.finalMessage();

          const textParts = response.content
            .filter((b): b is Anthropic.TextBlock => b.type === "text")
            .map((b) => b.text);
          if (textParts.length) savedParts.push(textParts.join("\n"));

          if (response.stop_reason !== "tool_use") break;

          messages.push({ role: "assistant", content: response.content });

          const toolResults: Anthropic.ToolResultBlockParam[] = [];
          for (const block of response.content) {
            if (block.type === "tool_use") {
              const result = await runTool(
                block.name,
                block.input as Record<string, unknown>
              );
              push({ t: "tool", v: TOOL_LABELS[block.name] ?? block.name });
              toolResults.push({
                type: "tool_result",
                tool_use_id: block.id,
                content: result,
              });
            }
          }
          messages.push({ role: "user", content: toolResults });
        }

        const finalText = savedParts.join("\n\n").trim();
        if (finalText) {
          await supabase
            .from("messages")
            .insert({ role: "assistant", content: finalText, session_id });
        }
        push({ t: "end" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        push({ t: "err", v: msg });
        // Persist the failure too, so a client that left and came back
        // sees what happened instead of waiting forever.
        try {
          const partial = savedParts.join("\n\n").trim();
          await supabase.from("messages").insert({
            role: "assistant",
            content: `${partial ? partial + "\n\n" : ""}Something went wrong generating that reply (${msg.slice(0, 160)}). Send it again.`,
            session_id,
          });
        } catch {
          /* nothing more to do */
        }
      } finally {
        clearInterval(heartbeat);
        settle();
      }
      try {
        controller.close();
      } catch {
        /* already closed by disconnect */
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
