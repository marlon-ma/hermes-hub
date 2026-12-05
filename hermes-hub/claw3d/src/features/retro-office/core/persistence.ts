import {
  ATM_MIGRATION_KEY,
  GYM_ROOM_MIGRATION_KEY,
  PHONE_BOOTH_MIGRATION_KEY,
  QA_LAB_MIGRATION_KEY,
  SERVER_ROOM_MIGRATION_KEY,
  STORAGE_KEY,
  MUSALLA_MIGRATION_KEY,
} from "@/features/retro-office/core/constants";
import type { FurnitureItem } from "@/features/retro-office/core/types";

const resolveStorageKey = (key: string, namespace = "default") =>
  namespace === "default" ? key : `${key}:${namespace}`;

const hasStorageFlag = (key: string, namespace = "default") => {
  try {
    return localStorage.getItem(resolveStorageKey(key, namespace)) === "1";
  } catch {
    return false;
  }
};

const markStorageFlag = (key: string, namespace = "default") => {
  try {
    localStorage.setItem(resolveStorageKey(key, namespace), "1");
  } catch {
    /* ignore */
  }
};

export const saveFurniture = (items: FurnitureItem[], namespace = "default") => {
  try {
    localStorage.setItem(resolveStorageKey(STORAGE_KEY, namespace), JSON.stringify(items));
  } catch {
    /* ignore */
  }
};

// The SMS booth was removed from the office; saved layouts may still contain
// one. Loaders drop retired items so legacy layouts keep loading cleanly.
export const isRetiredFurnitureType = (type: unknown): boolean =>
  type === "sms_booth";

export const loadFurniture = (namespace = "default"): FurnitureItem[] | null => {
  try {
    const raw = localStorage.getItem(resolveStorageKey(STORAGE_KEY, namespace));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const items = (parsed as FurnitureItem[]).filter(
      (item) => !isRetiredFurnitureType(item?.type),
    );
    return items.length > 0 ? items : null;
  } catch {
    return null;
  }
};

export const hasAtmMigrationApplied = (namespace = "default") =>
  hasStorageFlag(ATM_MIGRATION_KEY, namespace);

export const markAtmMigrationApplied = (namespace = "default") => {
  markStorageFlag(ATM_MIGRATION_KEY, namespace);
};

export const hasServerRoomMigrationApplied = (namespace = "default") =>
  hasStorageFlag(SERVER_ROOM_MIGRATION_KEY, namespace);

export const markServerRoomMigrationApplied = (namespace = "default") => {
  markStorageFlag(SERVER_ROOM_MIGRATION_KEY, namespace);
};

export const hasGymRoomMigrationApplied = (namespace = "default") =>
  hasStorageFlag(GYM_ROOM_MIGRATION_KEY, namespace);

export const markGymRoomMigrationApplied = (namespace = "default") => {
  markStorageFlag(GYM_ROOM_MIGRATION_KEY, namespace);
};

export const hasMusallaMigrationApplied = (namespace = "default") =>
  hasStorageFlag(MUSALLA_MIGRATION_KEY, namespace);

export const markMusallaMigrationApplied = (namespace = "default") => {
  markStorageFlag(MUSALLA_MIGRATION_KEY, namespace);
};

export const hasQaLabMigrationApplied = (namespace = "default") =>
  hasStorageFlag(QA_LAB_MIGRATION_KEY, namespace);

export const markQaLabMigrationApplied = (namespace = "default") => {
  markStorageFlag(QA_LAB_MIGRATION_KEY, namespace);
};

export const hasPhoneBoothMigrationApplied = (namespace = "default") =>
  hasStorageFlag(PHONE_BOOTH_MIGRATION_KEY, namespace);

export const markPhoneBoothMigrationApplied = (namespace = "default") => {
  markStorageFlag(PHONE_BOOTH_MIGRATION_KEY, namespace);
};
