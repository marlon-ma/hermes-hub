/** A bearer credential belongs to the existing Hub account. It never maps an
 * email or a caller-supplied user id to another user's runtime. */
export function channelBearer(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization);
  if (!match || match[1].length > 16_384) throw new Error("Invalid bearer credential.");
  return match[1];
}

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}";
const command = new RegExp(`^/api/hermes/chat/${UUID}$`);
const approval = new RegExp(`^/api/approvals/${UUID}$`);
const conversation = /^\/api\/hermes\/conversations\/[a-zA-Z0-9_-]{1,80}$/;

/** Deliberately not a general bearer-auth front door to the management UI. */
export function isChannelRequest(pathname: string, method: string): boolean {
  if (pathname === "/api/hermes/channel" || pathname === "/api/hermes/conversations" || conversation.test(pathname)) return method === "GET";
  if (pathname === "/api/hermes/chat") return method === "POST";
  if (command.test(pathname)) return ["GET", "POST", "PATCH", "DELETE"].includes(method);
  if (approval.test(pathname)) return method === "GET" || method === "PATCH";
  return false;
}
