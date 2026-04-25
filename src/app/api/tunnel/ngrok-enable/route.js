import { NextResponse } from "next/server";
import { enableNgrok } from "@/lib/tunnel/tunnelManager";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const { authToken, domain } = body;

    const result = await enableNgrok(20128, authToken, domain);

    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    return NextResponse.json(result);
  } catch (error) {
    console.error("Ngrok enable error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
