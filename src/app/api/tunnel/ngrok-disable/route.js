import { NextResponse } from "next/server";
import { disableNgrok } from "@/lib/tunnel/tunnelManager";

export async function POST() {
  try {
    const result = await disableNgrok();
    return NextResponse.json(result);
  } catch (error) {
    console.error("Ngrok disable error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
