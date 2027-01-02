import { parseDockerTarget } from "./docker.js";
import { FleetConfig } from "./types.js";

const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";

const DEFAULT_SYNC_INTERVAL_SEC = 30;
const DEFAULT_MONITOR_INTERVAL_SEC = 60;
const MIN_SYNC_INTERVAL_SEC = 5;
const MAX_SYNC_INTERVAL_SEC = 2_147_483;
const MAX_INT32 = 2_147_483_647;
const DEFAULT_EVENT_DEBOUNCE_MS = 2000;
const MIN_EVENT_DEBOUNCE_MS = 100;
const MAX_EVENT_DEBOUNCE_MS = 60_000;
const FALSE_FLAGS = ["false", "0", "no", "off"];
const TRUE_FLAGS = ["true", "1", "yes", "on"];
const DEFAULT_IGNORE_LIST = ["kuvasz", "kuvasz-db", "kuvafleet"];

export const parseWildcardList = (raw: string | undefined, defaults: string[] = []): RegExp[] => {
  // Only an unset variable falls back to the defaults: an empty value means "ignore nothing".
  const list =
    raw === undefined
      ? defaults
      : raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
  return list.map((item) => {
    const escaped = item.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i");
  });
};

export const parseIgnoreList = (raw: string | undefined): RegExp[] => parseWildcardList(raw, DEFAULT_IGNORE_LIST);

export const parseIgnoreGroups = (raw: string | undefined): RegExp[] => parseWildcardList(raw);

export const parseIntervalSec = (raw: string | undefined): number => {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_SYNC_INTERVAL_SEC;

  const sec = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(sec) || sec <= 0) {
    console.warn(`[kuvafleet] Ignoring SYNC_INTERVAL="${raw}"; using ${DEFAULT_SYNC_INTERVAL_SEC} seconds.`);
    return DEFAULT_SYNC_INTERVAL_SEC;
  }

  const clamped = Math.min(MAX_SYNC_INTERVAL_SEC, Math.max(MIN_SYNC_INTERVAL_SEC, sec));
  if (clamped !== sec) {
    console.warn(`[kuvafleet] SYNC_INTERVAL="${raw}" is out of range; using ${clamped} seconds.`);
  }

  return clamped;
};

export const parseDefaultIntervalSec = (raw: string | undefined): number => {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_MONITOR_INTERVAL_SEC;

  const sec = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(sec) || sec <= 0) {
    console.warn(`[kuvafleet] Ignoring DEFAULT_INTERVAL="${raw}"; using ${DEFAULT_MONITOR_INTERVAL_SEC} seconds.`);
    return DEFAULT_MONITOR_INTERVAL_SEC;
  }

  const clamped = Math.min(MAX_SYNC_INTERVAL_SEC, Math.max(MIN_SYNC_INTERVAL_SEC, sec));
  if (clamped !== sec) {
    console.warn(`[kuvafleet] DEFAULT_INTERVAL="${raw}" is out of range; using ${clamped} seconds.`);
  }

  return clamped;
};

export const parseIntegrationsList = (raw: string): string[] =>
  Array.from(
    new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );

export const parseDefaultIntegrations = (raw: string | undefined): string[] | undefined => {
  if (raw === undefined) return undefined;
  const list = parseIntegrationsList(raw);
  return list.length > 0 ? list : undefined;
};

export const parseOptionalPositiveInt = (name: string, raw: string | undefined, unit = ""): number | undefined => {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const value = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(value) || value <= 0) {
    console.warn(`[kuvafleet] Ignoring ${name}="${raw}"; using Kuvasz default.`);
    return undefined;
  }

  const clamped = Math.min(MAX_INT32, value);
  if (clamped !== value) {
    console.warn(`[kuvafleet] ${name}="${raw}" is out of range; using ${clamped}${unit}.`);
  }

  return clamped;
};

export const parseEventDebounceMs = (raw: string | undefined): number => {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_EVENT_DEBOUNCE_MS;

  const ms = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(ms) || ms <= 0) {
    console.warn(`[kuvafleet] Ignoring EVENT_DEBOUNCE_MS="${raw}"; using ${DEFAULT_EVENT_DEBOUNCE_MS}ms.`);
    return DEFAULT_EVENT_DEBOUNCE_MS;
  }

  const clamped = Math.min(MAX_EVENT_DEBOUNCE_MS, Math.max(MIN_EVENT_DEBOUNCE_MS, ms));
  if (clamped !== ms) {
    console.warn(`[kuvafleet] EVENT_DEBOUNCE_MS="${raw}" is out of range; using ${clamped}ms.`);
  }

  return clamped;
};

export const parseOptionalFlag = (raw: string | undefined): boolean | undefined => {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;

  if (FALSE_FLAGS.includes(value)) return false;
  if (TRUE_FLAGS.includes(value)) return true;

  return undefined;
};

export const parseFlag = (name: string, raw: string | undefined, fallback: boolean): boolean => {
  const value = raw?.trim();
  if (!value) return fallback;

  const parsed = parseOptionalFlag(value);
  if (parsed !== undefined) return parsed;

  console.warn(`[kuvafleet] Ignoring ${name}="${raw}"; using ${fallback}.`);
  return fallback;
};

export const parseKuvaszUrl = (raw: string | undefined): string => {
  const value = raw?.trim() || "http://kuvasz:8080";
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid KUVASZ_URL "${value}": must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported KUVASZ_URL scheme "${parsed.protocol}" in "${value}" (supported: http://, https://).`);
  }
  return value;
};

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): FleetConfig => {
  const kuvaszUrl = parseKuvaszUrl(env.KUVASZ_URL);
  const kuvaszApiKey = env.KUVASZ_API_KEY?.trim();

  if (!kuvaszApiKey) {
    throw new Error("Missing required env: KUVASZ_API_KEY must be provided.");
  }

  const dockerSocket = env.DOCKER_HOST?.trim() || env.DOCKER_SOCKET?.trim() || DEFAULT_DOCKER_SOCKET;
  parseDockerTarget(dockerSocket);

  return {
    kuvaszUrl,
    kuvaszApiKey,
    kuvaszDockerHost: env.KUVASZ_DOCKER_HOST?.trim() || "local",
    dockerSocket,
    syncIntervalMs: parseIntervalSec(env.SYNC_INTERVAL) * 1000,
    autoDeregister: parseFlag("AUTO_DEREGISTER", env.AUTO_DEREGISTER, true),
    defaultGroup: env.DEFAULT_GROUP?.trim() || "Standalone",
    defaultInterval: parseDefaultIntervalSec(env.DEFAULT_INTERVAL),
    defaultIntegrations: parseDefaultIntegrations(env.DEFAULT_INTEGRATIONS),
    failureCountThreshold: parseOptionalPositiveInt("FAILURE_COUNT_THRESHOLD", env.FAILURE_COUNT_THRESHOLD),
    timeoutMs: parseOptionalPositiveInt("TIMEOUT_MS", env.TIMEOUT_MS, "ms"),
    ignorePatterns: parseIgnoreList(env.IGNORE_CONTAINERS),
    ignoreGroupPatterns: parseIgnoreGroups(env.IGNORE_GROUPS),
    skipBuildx: parseFlag("SKIP_BUILDX", env.SKIP_BUILDX, true),
    skipSablier: parseFlag("SKIP_SABLIER", env.SKIP_SABLIER, true),
    skipExitedClean: parseFlag("SKIP_EXITED_CLEAN", env.SKIP_EXITED_CLEAN, true),
    metricsHistoryEnabled: parseFlag("METRICS_HISTORY_ENABLED", env.METRICS_HISTORY_ENABLED, false),
    restartAlertEnabled: parseFlag("RESTART_ALERT_ENABLED", env.RESTART_ALERT_ENABLED, true),
    eventsEnabled: parseFlag("EVENTS_ENABLED", env.EVENTS_ENABLED, true),
    eventDebounceMs: parseEventDebounceMs(env.EVENT_DEBOUNCE_MS),
  };
};
