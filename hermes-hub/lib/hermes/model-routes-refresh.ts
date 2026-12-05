import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REFRESH_SCRIPT =
  process.env.HERMES_MODEL_ROUTES_REFRESH_SCRIPT ??
  "/home/hermes/.local/lib/hermes-hub/model_routing_sync.py";

/**
 * Regenerate the Model Gateway routes file after a BYO-key change.
 *
 * The single routing layer is the local Model Gateway: the runtime always
 * calls it with its token, and `model-gateway-routes.json` decides whether a
 * request is company-paid or rides the owner's connected key. That file is
 * re-read by the gateway on every request (mtime check), so writing it here
 * takes effect instantly — no 30s reconcile loop, no runtime config rewrite,
 * no container recreation.
 *
 * Invoked by the model-connections API after save / model-change / revoke.
 * Best-effort: a failed refresh never fails the key operation itself (the
 * broker store still holds the key; the next boot-time oneshot or a manual
 * run heals the routes file).
 */
export async function refreshModelRoutes(): Promise<{ ok: boolean; error?: string }> {
  try {
    await execFileAsync("python3", [REFRESH_SCRIPT, "--once"], {
      env: process.env,
      timeout: 20_000,
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message.slice(0, 300) };
  }
}
