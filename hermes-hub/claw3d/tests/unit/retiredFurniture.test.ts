import { afterEach, describe, expect, it } from "vitest";

import { STORAGE_KEY } from "@/features/retro-office/core/constants";
import {
  isRetiredFurnitureType,
  loadFurniture,
} from "@/features/retro-office/core/persistence";
import type { FurnitureItem } from "@/features/retro-office/core/types";
import { normalizeOfficeLayoutSnapshot } from "@/lib/office/layoutSnapshot";

// The SMS booth was removed from the office, but layouts saved before the
// removal still contain sms_booth items. Every layout loader must drop them
// instead of crashing or rendering an interactive booth.
describe("retired furniture tolerance", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("flags sms_booth as retired", () => {
    expect(isRetiredFurnitureType("sms_booth")).toBe(true);
    expect(isRetiredFurnitureType("phone_booth")).toBe(false);
    expect(isRetiredFurnitureType(undefined)).toBe(false);
  });

  it("loads a saved layout containing an sms_booth and drops only the booth", () => {
    const legacyLayout: FurnitureItem[] = [
      { _uid: "fi_1", type: "desk_cubicle", x: 100, y: 300 },
      { _uid: "fi_2", type: "sms_booth", x: 700, y: 10, facing: 0 },
      { _uid: "fi_3", type: "phone_booth", x: 1050, y: 190, facing: 270 },
    ];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(legacyLayout));

    const loaded = loadFurniture();

    expect(loaded).not.toBeNull();
    expect(loaded?.map((item) => item.type)).toEqual([
      "desk_cubicle",
      "phone_booth",
    ]);
  });

  it("treats a layout with only retired items as empty", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([{ _uid: "fi_1", type: "sms_booth", x: 700, y: 10 }]),
    );

    expect(loadFurniture()).toBeNull();
  });

  it("drops sms_booth items from remote layout snapshots", () => {
    const snapshot = normalizeOfficeLayoutSnapshot({
      gatewayUrl: "https://example.test/gateway",
      timestamp: "2026-08-01T00:00:00.000Z",
      width: 1800,
      height: 720,
      furniture: [
        { _uid: "fi_1", type: "sms_booth", x: 700, y: 10 },
        { _uid: "fi_2", type: "couch", x: 400, y: 600 },
      ],
    });

    expect(snapshot).not.toBeNull();
    expect(snapshot?.furniture.map((item) => item.type)).toEqual(["couch"]);
  });
});
