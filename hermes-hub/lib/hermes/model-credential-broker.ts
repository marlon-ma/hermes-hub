import "server-only";

// Client for the loopback model credential broker
// (runtime-worker/model_credential_broker.py). Keys never transit this module
// after the initial store call in app/api/model-connections/route.ts —
// everything here operates on opaque broker references.

export type CredentialBroker = { serviceToken: string; url: URL };

export function credentialBroker(): CredentialBroker | null {
  const rawUrl = process.env.HERMES_MODEL_CREDENTIAL_BROKER_URL?.trim();
  const serviceToken = process.env.HERMES_MODEL_CREDENTIAL_BROKER_TOKEN?.trim();
  if (!rawUrl || !serviceToken) return null;
  const url = new URL(rawUrl);
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  const localDevelopment = process.env.NODE_ENV !== "production" && loopback;
  // The broker is loopback-only by design; https is accepted for a fronted
  // deployment, plain http only against loopback.
  if (url.protocol !== "https:" && !loopback && !localDevelopment) return null;
  return { serviceToken, url };
}

async function brokerFetch(
  broker: CredentialBroker,
  path: string,
  method: "POST" | "DELETE",
): Promise<{ ok: boolean; status: number; payload: Record<string, unknown> }> {
  const target = new URL(broker.url);
  target.pathname = `${target.pathname.replace(/\/$/, "")}${path}`;
  const response = await fetch(target, {
    cache: "no-store",
    headers: { Authorization: `Bearer ${broker.serviceToken}` },
    method,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { ok: response.ok, status: response.status, payload };
}

/** Delete the stored key behind a broker reference. Missing key counts as
 * removed — custody is already gone. */
export async function removeBrokerCredential(broker: CredentialBroker, reference: string): Promise<boolean> {
  try {
    const result = await brokerFetch(broker, `/${encodeURIComponent(reference)}`, "DELETE");
    return result.ok || result.status === 404;
  } catch {
    return false;
  }
}

export type CredentialCheck = "valid" | "rejected" | "unreachable";

/** Re-validate the stored key against its provider (zero-cost call). */
export async function validateBrokerCredential(broker: CredentialBroker, reference: string): Promise<CredentialCheck> {
  try {
    const result = await brokerFetch(broker, `/${encodeURIComponent(reference)}/validate`, "POST");
    if (result.ok) return "valid";
    if (result.status === 502 || result.status === 404) return "rejected";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}
