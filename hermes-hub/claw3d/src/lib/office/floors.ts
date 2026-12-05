export type FloorProvider =
  | "openclaw"
  | "hermes"
  | "paperclip"
  | "custom"
  | "demo"
  | "local"
  | "claw3d";
export type FloorZone = "building" | "outside";

export type FloorId =
  | "lobby"
  | "openclaw-ground"
  | "hermes-first"
  | "local-runtime"
  | "claw3d-runtime"
  | "custom-second"
  | "training"
  | "traders-floor"
  | "campus";

export type FloorKind = "lobby" | "runtime" | "training" | "market" | "campus";

export type FloorDefinition = {
  id: FloorId;
  label: string;
  shortLabel: string;
  provider: FloorProvider;
  kind: FloorKind;
  zone: FloorZone;
  enabled: boolean;
  sortOrder: number;
  runtimeProfileId: string | null;
};

export const OFFICE_FLOORS: readonly FloorDefinition[] = [
  {
    id: "lobby",
    label: "Lobby",
    shortLabel: "Lobby",
    provider: "demo",
    kind: "lobby",
    zone: "building",
    enabled: true,
    sortOrder: 0,
    runtimeProfileId: null,
  },
  {
    id: "openclaw-ground",
    label: "OpenClaw Floor",
    shortLabel: "OpenClaw",
    provider: "openclaw",
    kind: "runtime",
    zone: "building",
    enabled: true,
    sortOrder: 10,
    runtimeProfileId: "openclaw-default",
  },
  {
    id: "hermes-first",
    label: "Hermes Floor",
    shortLabel: "Hermes",
    provider: "hermes",
    kind: "runtime",
    zone: "building",
    enabled: true,
    sortOrder: 20,
    runtimeProfileId: "hermes-default",
  },
  {
    id: "local-runtime",
    label: "Local Runtime Floor",
    shortLabel: "Local",
    provider: "local",
    kind: "runtime",
    zone: "building",
    enabled: true,
    sortOrder: 25,
    runtimeProfileId: "local-default",
  },
  {
    id: "claw3d-runtime",
    label: "Claw3D Runtime Floor",
    shortLabel: "Claw3D",
    provider: "claw3d",
    kind: "runtime",
    zone: "building",
    enabled: true,
    sortOrder: 28,
    runtimeProfileId: "claw3d-default",
  },
  {
    id: "custom-second",
    label: "Custom Floor",
    shortLabel: "Custom",
    provider: "custom",
    kind: "runtime",
    zone: "building",
    enabled: true,
    sortOrder: 30,
    runtimeProfileId: "custom-default",
  },
  {
    id: "training",
    label: "Training Floor",
    shortLabel: "Training",
    provider: "demo",
    kind: "training",
    zone: "building",
    enabled: false,
    sortOrder: 40,
    runtimeProfileId: null,
  },
  {
    id: "traders-floor",
    label: "Trader's Floor",
    shortLabel: "Traders",
    provider: "demo",
    kind: "market",
    zone: "building",
    enabled: false,
    sortOrder: 50,
    runtimeProfileId: null,
  },
  {
    id: "campus",
    label: "Outside / Campus",
    shortLabel: "Campus",
    provider: "demo",
    kind: "campus",
    zone: "outside",
    enabled: false,
    sortOrder: 100,
    runtimeProfileId: null,
  },
] as const;

// Deployment floor allowlist. Upstream ships a whole building — a demo Lobby
// plus one runtime floor per backend it supports (OpenClaw, Local, Claw3D,
// Custom) — and every one is enabled. In the hub embed only the Hermes floor
// has a gateway behind it, so stepping onto any other floor produced an
// operator connect wizard ("No local gateway found", `npx openclaw gateway
// run`, ws://localhost:18790) inside our product. The active floor is also
// persisted, so one wrong step stuck there across reloads.
//
// NEXT_PUBLIC_OFFICE_FLOORS (comma-separated ids, inlined at build time)
// narrows the building. Unset keeps upstream's full set, so a standalone
// checkout is unaffected. Filtering here is enough because every helper below
// gates on `enabled`: the directory, the default floor, and the resolver that
// rescues a persisted floor which is no longer valid all follow from it.
const FLOOR_ALLOWLIST: ReadonlySet<string> | null = (() => {
  const raw = process.env.NEXT_PUBLIC_OFFICE_FLOORS?.trim();
  if (!raw) return null;
  const ids = raw.split(",").map((id) => id.trim()).filter(Boolean);
  return ids.length > 0 ? new Set(ids) : null;
})();

const DEPLOYED_OFFICE_FLOORS: readonly FloorDefinition[] = OFFICE_FLOORS.map((floor) =>
  FLOOR_ALLOWLIST === null || !floor.enabled
    ? floor
    : { ...floor, enabled: FLOOR_ALLOWLIST.has(floor.id) },
);

export const DEFAULT_ACTIVE_FLOOR_ID: FloorId =
  DEPLOYED_OFFICE_FLOORS.find((floor) => floor.enabled)?.id ?? "lobby";

const FLOOR_BY_ID: Readonly<Record<FloorId, FloorDefinition>> = DEPLOYED_OFFICE_FLOORS.reduce(
  (acc, floor) => {
    acc[floor.id] = floor;
    return acc;
  },
  {} as Record<FloorId, FloorDefinition>,
);

export const getOfficeFloor = (floorId: FloorId): FloorDefinition => FLOOR_BY_ID[floorId];

export const listEnabledOfficeFloors = (): FloorDefinition[] =>
  DEPLOYED_OFFICE_FLOORS.filter((floor) => floor.enabled);

export const listOfficeFloorsForProvider = (provider: FloorProvider): FloorDefinition[] =>
  DEPLOYED_OFFICE_FLOORS.filter((floor) => floor.provider === provider);

export const listOfficeFloorsForZone = (zone: FloorZone): FloorDefinition[] =>
  DEPLOYED_OFFICE_FLOORS.filter((floor) => floor.zone === zone);

export const resolveActiveOfficeFloorId = (floorId: FloorId | null | undefined): FloorId => {
  if (floorId && FLOOR_BY_ID[floorId]?.enabled) {
    return floorId;
  }
  return listEnabledOfficeFloors()[0]?.id ?? DEFAULT_ACTIVE_FLOOR_ID;
};

/**
 * Floors visible in the nav for a given active adapter.
 * - Lobby (kind="lobby") always shown.
 * - Runtime floors shown only when their provider matches the active adapter.
 * - Non-runtime enabled floors (training, market, campus) always shown.
 *
 * When activeAdapterType is null/undefined/"demo", only lobby + non-runtime floors appear.
 */
export const listAvailableFloorsForAdapter = (
  activeAdapterType: FloorProvider | "demo" | null | undefined,
): FloorDefinition[] => {
  return DEPLOYED_OFFICE_FLOORS.filter((floor) => {
    if (!floor.enabled) return false;
    if (floor.kind === "lobby") return true;
    if (floor.kind === "runtime") {
      return (
        Boolean(activeAdapterType) &&
        activeAdapterType !== "demo" &&
        floor.provider === activeAdapterType
      );
    }
    // training / market / campus
    return true;
  });
};

export const getAdjacentEnabledOfficeFloorId = (
  floorId: FloorId,
  direction: 1 | -1,
): FloorId => {
  const enabled = listEnabledOfficeFloors();
  const activeId = resolveActiveOfficeFloorId(floorId);
  const currentIndex = enabled.findIndex((floor) => floor.id === activeId);
  if (currentIndex < 0 || enabled.length === 0) {
    return DEFAULT_ACTIVE_FLOOR_ID;
  }
  const nextIndex = (currentIndex + direction + enabled.length) % enabled.length;
  return enabled[nextIndex]?.id ?? DEFAULT_ACTIVE_FLOOR_ID;
};
