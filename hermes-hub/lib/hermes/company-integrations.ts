import "server-only";

export type CompanyIntegrationProvider = "github" | "notion" | "intercom";
export type CompanyIntegrationOperation =
  | "status"
  | "authorize_start"
  | "authorize_complete"
  | "connect_token"
  | "set_enabled"
  | "revoke";

export class CompanyIntegrationError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "CompanyIntegrationError";
  }
}
