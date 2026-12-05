import { createServerClient } from "@supabase/ssr";
import { cookies, headers } from "next/headers";
import { createClient as createBearerClient } from "@supabase/supabase-js";
import { channelBearer } from "@/lib/hermes/channel-auth";
import { getSupabaseConfig } from "@/lib/supabase/config";

export async function createClient() {
  const token = channelBearer((await headers()).get("authorization"));
  const { url, publishableKey } = getSupabaseConfig();
  if (token) {
    // A native/channel request has no cookie session. In particular, never let
    // a stale browser cookie replace its selected account or refresh its token.
    return createBearerClient(url, publishableKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  const cookieStore = await cookies();

  return createServerClient(url, publishableKey, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (cookiesToSet) => {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options),
          );
        } catch {
          // Server Components cannot write cookies; proxy.ts refreshes them.
        }
      },
    },
  });
}
