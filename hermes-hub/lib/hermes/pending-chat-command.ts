export type PendingChatAttachment = {
  dataUrl: string;
  id: string;
  kind: "image";
  mimeType: string;
  name: string;
  size: number;
};

export type PendingChatCommandPayload = {
  agentId?: string;
  attachments: Array<{
    dataUrl: string;
    mimeType: string;
    name: string;
  }>;
  commandId: string;
  conversationId: string;
  goalMode: boolean;
  message: string;
  model?: string;
  provider?: string;
  recoveryPrincipal: string;
  title?: string;
  workspaceMode: "company" | "personal";
};

export type PendingChatCommand = {
  assistantMessageId: string;
  commandId: string;
  createdAt: number;
  payload: PendingChatCommandPayload;
  recoveryPrincipal: string;
  scopeKey: string;
  userMessage: {
    attachments: PendingChatAttachment[];
    content: string;
    id: string;
  };
  version: 2;
};

type PendingChatCommandInput = {
  agentId?: string;
  assistantMessageId: string;
  attachments: PendingChatAttachment[];
  commandId: string;
  conversationId: string;
  createdAt?: number;
  goalMode: boolean;
  message: string;
  model: { id: string; provider?: string } | null;
  recoveryPrincipal: string;
  title?: string;
  userMessageId: string;
  workspaceMode: "company" | "personal";
};

const DATABASE_NAME = "hermes-chat-commands";
const DATABASE_VERSION = 2;
const STORE_NAME = "pending";
const SCOPE_INDEX = "scopeKey";

const LEGACY_UNSCOPED_STORAGE_KEYS = new Set([
  "hermes-draft-order",
  "hermes-goal-mode:company",
  "hermes-goal-mode:personal",
  "hermes-seen-company",
  "hermes-seen-personal",
]);
const LEGACY_UNSCOPED_STORAGE_PREFIXES = [
  "hermes-active-command:company:",
  "hermes-active-command:personal:",
  "hermes-chat-model:company:",
  "hermes-chat-model:personal:",
  "hermes-draft:company:",
  "hermes-draft:personal:",
  "hermes-speak:company:",
  "hermes-speak:personal:",
];

type RemovableBrowserStorage = Pick<Storage, "key" | "length" | "removeItem">;

/** Data written before recovery principals existed cannot be attributed to an
 * organization membership safely. Delete it instead of guessing an owner. */
export function isLegacyUnscopedChatStorageKey(key: string): boolean {
  return LEGACY_UNSCOPED_STORAGE_KEYS.has(key) ||
    LEGACY_UNSCOPED_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function clearLegacyUnscopedChatStorage(storage: RemovableBrowserStorage): number {
  const keys: string[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key && isLegacyUnscopedChatStorageKey(key)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
    return keys.length;
  } catch {
    return 0;
  }
}

export function pendingChatCommandScopeKey(input: {
  agentId?: string;
  conversationId: string;
  recoveryPrincipal: string;
  workspaceMode: "company" | "personal";
}): string {
  return `${input.recoveryPrincipal}:${input.workspaceMode}:${input.agentId ?? "workspace"}:${input.conversationId}`;
}

export function createPendingChatCommand(input: PendingChatCommandInput): PendingChatCommand {
  const payload: PendingChatCommandPayload = {
    ...(input.agentId ? { agentId: input.agentId } : {}),
    attachments: input.attachments.map(({ dataUrl, mimeType, name }) => ({ dataUrl, mimeType, name })),
    commandId: input.commandId,
    conversationId: input.conversationId,
    goalMode: input.goalMode,
    message: input.message,
    ...(input.model
      ? { model: input.model.id, ...(input.model.provider ? { provider: input.model.provider } : {}) }
      : {}),
    recoveryPrincipal: input.recoveryPrincipal,
    ...(input.title !== undefined ? { title: input.title } : {}),
    workspaceMode: input.workspaceMode,
  };
  return {
    assistantMessageId: input.assistantMessageId,
    commandId: input.commandId,
    createdAt: input.createdAt ?? Date.now(),
    payload,
    recoveryPrincipal: input.recoveryPrincipal,
    scopeKey: pendingChatCommandScopeKey(input),
    userMessage: {
      attachments: input.attachments.map((attachment) => ({ ...attachment })),
      content: input.message,
      id: input.userMessageId,
    },
    version: 2,
  };
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function parsePendingChatCommand(value: unknown): PendingChatCommand | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<PendingChatCommand>;
  const payload = candidate.payload as Partial<PendingChatCommandPayload> | undefined;
  const userMessage = candidate.userMessage as Partial<PendingChatCommand["userMessage"]> | undefined;
  if (
    candidate.version !== 2 ||
    !isString(candidate.commandId) ||
    !isString(candidate.assistantMessageId) ||
    !isString(candidate.scopeKey) ||
    !isString(candidate.recoveryPrincipal) ||
    typeof candidate.createdAt !== "number" ||
    !Number.isFinite(candidate.createdAt) ||
    !payload ||
    payload.commandId !== candidate.commandId ||
    !isString(payload.conversationId) ||
    (payload.workspaceMode !== "company" && payload.workspaceMode !== "personal") ||
    typeof payload.goalMode !== "boolean" ||
    typeof payload.message !== "string" ||
    (payload.agentId !== undefined && !isString(payload.agentId)) ||
    (payload.model !== undefined && !isString(payload.model)) ||
    (payload.provider !== undefined && !isString(payload.provider)) ||
    payload.recoveryPrincipal !== candidate.recoveryPrincipal ||
    (payload.title !== undefined && typeof payload.title !== "string") ||
    !Array.isArray(payload.attachments) ||
    !userMessage ||
    !isString(userMessage.id) ||
    userMessage.content !== payload.message ||
    !Array.isArray(userMessage.attachments)
  ) return null;

  const expectedScope = pendingChatCommandScopeKey({
    agentId: payload.agentId,
    conversationId: payload.conversationId,
    recoveryPrincipal: candidate.recoveryPrincipal,
    workspaceMode: payload.workspaceMode,
  });
  if (candidate.scopeKey !== expectedScope) return null;
  if (!payload.attachments.every((attachment) =>
    attachment &&
    typeof attachment === "object" &&
    isString(attachment.dataUrl) &&
    isString(attachment.mimeType) &&
    isString(attachment.name)
  )) return null;
  if (!userMessage.attachments.every((attachment) =>
    attachment &&
    attachment.kind === "image" &&
    isString(attachment.id) &&
    isString(attachment.dataUrl) &&
    isString(attachment.mimeType) &&
    isString(attachment.name) &&
    typeof attachment.size === "number" &&
    Number.isFinite(attachment.size) &&
    attachment.size >= 0
  )) return null;
  if (
    payload.attachments.length !== userMessage.attachments.length ||
    payload.attachments.some((attachment, index) => {
      const restored = userMessage.attachments?.[index];
      return !restored ||
        attachment.dataUrl !== restored.dataUrl ||
        attachment.mimeType !== restored.mimeType ||
        attachment.name !== restored.name;
    })
  ) return null;

  return candidate as PendingChatCommand;
}

function openDatabase(factory: IDBFactory | undefined): Promise<IDBDatabase | null> {
  if (!factory) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (database: IDBDatabase | null) => {
      if (settled) {
        database?.close();
        return;
      }
      settled = true;
      resolve(database);
    };
    try {
      const request = factory.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = (event) => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          const store = database.createObjectStore(STORE_NAME, { keyPath: "commandId" });
          store.createIndex(SCOPE_INDEX, SCOPE_INDEX, { unique: false });
          return;
        }
        const store = request.transaction?.objectStore(STORE_NAME);
        // Version 1 envelopes contained prompts and image bytes without an
        // authenticated owner namespace. They cannot be migrated safely.
        if (event.oldVersion < 2) store?.clear();
        if (store && !store.indexNames.contains(SCOPE_INDEX)) {
          store.createIndex(SCOPE_INDEX, SCOPE_INDEX, { unique: false });
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function browserIndexedDb(): IDBFactory | undefined {
  return typeof indexedDB === "undefined" ? undefined : indexedDB;
}

export async function persistPendingChatCommand(
  command: PendingChatCommand,
  factory: IDBFactory | undefined = browserIndexedDb(),
): Promise<boolean> {
  const database = await openDatabase(factory);
  if (!database) return false;
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).put(command);
      transaction.oncomplete = () => { database.close(); resolve(true); };
      transaction.onabort = () => { database.close(); resolve(false); };
      transaction.onerror = () => { database.close(); resolve(false); };
    } catch {
      database.close();
      resolve(false);
    }
  });
}

export async function readPendingChatCommand(
  commandId: string,
  recoveryPrincipal: string,
  factory: IDBFactory | undefined = browserIndexedDb(),
): Promise<PendingChatCommand | null> {
  const database = await openDatabase(factory);
  if (!database) return null;
  return new Promise((resolve) => {
    try {
      const request = database.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(commandId);
      request.onsuccess = () => {
        database.close();
        const command = parsePendingChatCommand(request.result);
        resolve(command?.recoveryPrincipal === recoveryPrincipal ? command : null);
      };
      request.onerror = () => { database.close(); resolve(null); };
    } catch {
      database.close();
      resolve(null);
    }
  });
}

export async function readPendingChatCommandForScope(
  scopeKey: string,
  factory: IDBFactory | undefined = browserIndexedDb(),
): Promise<PendingChatCommand | null> {
  const database = await openDatabase(factory);
  if (!database) return null;
  return new Promise((resolve) => {
    try {
      const request = database
        .transaction(STORE_NAME, "readonly")
        .objectStore(STORE_NAME)
        .index(SCOPE_INDEX)
        .getAll(scopeKey);
      request.onsuccess = () => {
        database.close();
        let latest: PendingChatCommand | null = null;
        for (const value of request.result) {
          const command = parsePendingChatCommand(value);
          if (command && (!latest || command.createdAt > latest.createdAt)) latest = command;
        }
        resolve(latest);
      };
      request.onerror = () => { database.close(); resolve(null); };
    } catch {
      database.close();
      resolve(null);
    }
  });
}

export async function deletePendingChatCommand(
  commandId: string,
  factory: IDBFactory | undefined = browserIndexedDb(),
): Promise<boolean> {
  const database = await openDatabase(factory);
  if (!database) return false;
  return new Promise((resolve) => {
    try {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).delete(commandId);
      transaction.oncomplete = () => { database.close(); resolve(true); };
      transaction.onabort = () => { database.close(); resolve(false); };
      transaction.onerror = () => { database.close(); resolve(false); };
    } catch {
      database.close();
      resolve(false);
    }
  });
}

/** Remove browser-local recovery envelopes when the authenticated owner signs
 * out. Command rows remain server-side, so a later login still fails closed on
 * any uncertain session barrier without exposing one account's prompt or image
 * bytes to the next account using this browser profile. */
export function clearPendingChatCommands(
  factory: IDBFactory | undefined = browserIndexedDb(),
): Promise<boolean> {
  if (!factory) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const request = factory.deleteDatabase(DATABASE_NAME);
      request.onsuccess = () => resolve(true);
      request.onerror = () => resolve(false);
      request.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
