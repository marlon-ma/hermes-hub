export const COMPANY_BRAIN_CONFIG_SCHEMA_VERSION = 1;

export const COMPANY_BRAIN_SERVICE_TIERS = ["default", "flex", "priority"] as const;
export const COMPANY_BRAIN_REASONING_EFFORTS = ["low", "medium", "high"] as const;
export const COMPANY_BRAIN_APPROVAL_MODES = ["manual", "always", "off"] as const;
export const COMPANY_BRAIN_TERMINAL_BACKENDS = ["local", "docker", "modal", "daytona"] as const;
export const COMPANY_BRAIN_MODEL_IDS = [
  "openai-codex/gpt-5.6-terra",
  "openai-codex/gpt-5.6-sol",
  "openai-codex/gpt-5.6-luna",
  "openai-codex/gpt-5.6-terra-pro",
  "openai-codex/gpt-5.6-sol-pro",
  "openai-codex/gpt-5.6-luna-pro",
  "openai-codex/gpt-5.5",
  "openai-codex/gpt-5.4",
  "openai-codex/gpt-5.4-mini",
  "openai-codex/gpt-5.3-codex-spark",
  "gpt-5.4",
] as const;

export type CompanyBrainConfig = {
  agent: {
    max_turns: number;
    service_tier: typeof COMPANY_BRAIN_SERVICE_TIERS[number];
  };
  delegation: {
    max_concurrent_children: number;
    max_iterations: number;
    reasoning_effort: typeof COMPANY_BRAIN_REASONING_EFFORTS[number];
  };
  memory: {
    compression_enabled: boolean;
    compression_threshold: number;
    enabled: boolean;
    protect_last_n: number;
    provider: "native";
  };
  model: {
    context_length: number;
    default: string;
    fallback_providers: string[];
  };
  runtime: {
    modal_image: string;
    terminal_backend: typeof COMPANY_BRAIN_TERMINAL_BACKENDS[number];
    terminal_timeout_seconds: number;
    tool_output_max_bytes: number;
    toolsets: string[];
  };
  safety: {
    allow_private_urls: boolean;
    approval_mode: typeof COMPANY_BRAIN_APPROVAL_MODES[number];
    checkpoints_enabled: boolean;
    redact_secrets: true;
  };
};

export const DEFAULT_COMPANY_BRAIN_CONFIG: CompanyBrainConfig = {
  agent: { max_turns: 48, service_tier: "default" },
  delegation: {
    // 2, not 3: this default is applied verbatim to the Company runtime, and
    // it used to silently overwrite the hardware-derived cap the provisioner
    // bakes in (runtime_config_baseline.OPTIMIZED_BASELINE["delegation"]).
    // Both containers are 2 vCPU / 4 GiB; 3 concurrent children is what wedged
    // a runtime on 2026-08-06. The input still allows 3 for a bigger box —
    // raise cpus/mem_limit first.
    max_concurrent_children: 2,
    max_iterations: 20,
    reasoning_effort: "medium",
  },
  memory: {
    compression_enabled: true,
    compression_threshold: 0.82,
    enabled: true,
    protect_last_n: 6,
    provider: "native",
  },
  model: {
    context_length: 128_000,
    default: "openai-codex/gpt-5.6-terra",
    fallback_providers: [],
  },
  runtime: {
    modal_image: "",
    terminal_backend: "local",
    terminal_timeout_seconds: 120,
    tool_output_max_bytes: 200_000,
    toolsets: ["terminal", "web", "memory"],
  },
  safety: {
    allow_private_urls: false,
    approval_mode: "manual",
    checkpoints_enabled: true,
    redact_secrets: true,
  },
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function integer(value: unknown, minimum: number, maximum: number) {
  return Number.isInteger(value) && Number(value) >= minimum && Number(value) <= maximum
    ? Number(value)
    : null;
}

function finite(value: unknown, minimum: number, maximum: number) {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum
    ? value
    : null;
}

function enumValue<const T extends readonly string[]>(value: unknown, values: T) {
  return typeof value === "string" && (values as readonly string[]).includes(value)
    ? value as T[number]
    : null;
}

function stringList(value: unknown, maximumItems: number, pattern: RegExp) {
  if (!Array.isArray(value) || value.length > maximumItems) return null;
  const result = [...new Set(value.flatMap((item) => (
    typeof item === "string" && pattern.test(item.trim()) ? [item.trim()] : []
  )))];
  return result.length === value.length ? result : null;
}

export function parseCompanyBrainConfig(value: unknown): CompanyBrainConfig | null {
  const root = record(value);
  const model = record(root?.model);
  const agent = record(root?.agent);
  const delegation = record(root?.delegation);
  const memory = record(root?.memory);
  const safety = record(root?.safety);
  const runtime = record(root?.runtime);
  if (!root || !model || !agent || !delegation || !memory || !safety || !runtime) return null;

  const defaultModel = typeof model.default === "string"
    && (COMPANY_BRAIN_MODEL_IDS as readonly string[]).includes(model.default)
    ? model.default
    : null;
  const contextLength = integer(model.context_length, 4_096, 2_000_000);
  const fallbackProviders = stringList(model.fallback_providers, 8, /^[a-z0-9][a-z0-9_-]{0,39}$/);
  const maxTurns = integer(agent.max_turns, 1, 200);
  const serviceTier = enumValue(agent.service_tier, COMPANY_BRAIN_SERVICE_TIERS);
  const maxConcurrentChildren = integer(delegation.max_concurrent_children, 1, 3);
  const maxIterations = integer(delegation.max_iterations, 1, 100);
  const reasoningEffort = enumValue(delegation.reasoning_effort, COMPANY_BRAIN_REASONING_EFFORTS);
  const compressionThreshold = finite(memory.compression_threshold, 0.5, 0.95);
  const protectLastN = integer(memory.protect_last_n, 1, 50);
  const approvalMode = enumValue(safety.approval_mode, COMPANY_BRAIN_APPROVAL_MODES);
  const terminalBackend = enumValue(runtime.terminal_backend, COMPANY_BRAIN_TERMINAL_BACKENDS);
  const terminalTimeout = integer(runtime.terminal_timeout_seconds, 5, 900);
  const toolOutputMaxBytes = integer(runtime.tool_output_max_bytes, 16_384, 5_000_000);
  const toolsets = stringList(runtime.toolsets, 30, /^[a-z0-9][a-z0-9_-]{0,63}$/);
  const modalImage = typeof runtime.modal_image === "string" && runtime.modal_image.length <= 240
    ? runtime.modal_image.trim()
    : null;

  if (
    !defaultModel || !contextLength || !fallbackProviders || !maxTurns || !serviceTier
    || !maxConcurrentChildren || !maxIterations || !reasoningEffort
    || typeof memory.enabled !== "boolean" || memory.provider !== "native"
    || typeof memory.compression_enabled !== "boolean" || compressionThreshold === null || !protectLastN
    || !approvalMode || typeof safety.allow_private_urls !== "boolean"
    || typeof safety.checkpoints_enabled !== "boolean" || safety.redact_secrets !== true
    || !terminalBackend || !terminalTimeout || !toolOutputMaxBytes || !toolsets || modalImage === null
  ) return null;

  return {
    agent: { max_turns: maxTurns, service_tier: serviceTier },
    delegation: {
      max_concurrent_children: maxConcurrentChildren,
      max_iterations: maxIterations,
      reasoning_effort: reasoningEffort,
    },
    memory: {
      compression_enabled: memory.compression_enabled,
      compression_threshold: compressionThreshold,
      enabled: memory.enabled,
      protect_last_n: protectLastN,
      provider: "native",
    },
    model: {
      context_length: contextLength,
      default: defaultModel,
      fallback_providers: fallbackProviders,
    },
    runtime: {
      modal_image: modalImage,
      terminal_backend: terminalBackend,
      terminal_timeout_seconds: terminalTimeout,
      tool_output_max_bytes: toolOutputMaxBytes,
      toolsets,
    },
    safety: {
      allow_private_urls: safety.allow_private_urls,
      approval_mode: approvalMode,
      checkpoints_enabled: safety.checkpoints_enabled,
      redact_secrets: true,
    },
  };
}
