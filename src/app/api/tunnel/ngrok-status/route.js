import { NextResponse } from "next/server";
import { getNgrokStatus } from "@/lib/tunnel/tunnelManager";

export async function GET() {
  try {
    const status = await getNgrokStatus();
    return NextResponse.json(status);
  } catch (error) {
    console.error("Ngrok status error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
