import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { getRpcSession } from "@/lib/rpc-manager";
import { openSessionManager, resolveSessionPath } from "@/lib/session-reader";
import { deriveLabel, getSessionPriorityHandle, lastPriority, type SessionPriorityState } from "@/lib/session-priority";

export const dynamic = "force-dynamic";

// GET: the session's ollamaMQ label and priority (fork-only, docs/agents/session-priority.md).
// A live session answers from its extension; any other is read from its file and never started.
// Setting goes through POST /api/agent/[id] { type: "set_session_priority", priority }.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const handle = getRpcSession(id)?.isAlive() ? getSessionPriorityHandle(id) : undefined;
    if (handle) return NextResponse.json({ ...handle.get(), live: true }, { headers: { "Cache-Control": "no-store" } });

    const path = await resolveSessionPath(id);
    if (!path) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const sm = openSessionManager(path);
    const entries = sm.getBranch() as unknown[];
    const body: SessionPriorityState & { live: false } = {
      priority: lastPriority(entries),
      label: deriveLabel(sm.getSessionName(), entries, sm.getCwd()),
      live: false,
    };
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
