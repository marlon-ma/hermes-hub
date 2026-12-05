import { NextResponse } from "next/server";
export async function GET(
  _request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  await context.params;
  return NextResponse.json({ error: "Integration jobs were removed; requests now go directly to the private runtime." }, { status: 410 });
}
