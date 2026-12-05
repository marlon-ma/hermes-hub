import { NextResponse } from "next/server";

/**
 * Manual agent creation — retired.
 *
 * Definitions created here had no skill behind them and nothing executed them:
 * agents are built by talking to Hermes at /agents/new, which writes the agent
 * as a skill inside the Personal runtime and registers it through the
 * `hawala-hub` MCP server (`public.register_runtime_agent_definition`).
 *
 * This handler stays as a 410 so no future surface wires to it by accident and
 * ships fiction. If you are looking for the creation path, it is the
 * conversation — see components/agent-setup-chat.tsx.
 */
export function POST() {
  return NextResponse.json(
    { error: "Agents are created by talking to Hermes at /agents/new." },
    { status: 410 },
  );
}
