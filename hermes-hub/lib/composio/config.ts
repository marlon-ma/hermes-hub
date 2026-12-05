// Server-only entry point for personal Composio configuration. The parsing
// logic lives in ./config-core (pure, test-covered); this wrapper exists so
// that any module holding the Composio API key path can never be pulled into
// a client bundle. Application code imports from here, tests import the core.
import "server-only";

export { getPersonalComposioConfig } from "./config-core";
export type { PersonalComposioConfig } from "./config-core";
