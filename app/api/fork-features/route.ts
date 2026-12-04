import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { readForkFeatures, writeForkFeatures } from "@/lib/fork-features";
import { isForkFeature } from "@/lib/fork-feature-types";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

// The fork's feature switches (fork-only, docs/fork-release.md): Settings › General.
export async function GET() {
  return NextResponse.json(readForkFeatures(), { headers: { "Cache-Control": "no-store" } });
}

// PUT { feature, enabled }: answers every switch as stored.
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  try {
    const body = await req.json() as { feature?: unknown; enabled?: unknown };
    if (!isForkFeature(body.feature) || typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "feature and enabled are required" }, { status: 400 });
    }
    return NextResponse.json(await writeForkFeatures({ [body.feature]: body.enabled }));
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
