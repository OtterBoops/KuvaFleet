import { FleetConfig } from "./types.js";

const DEFAULT_SYNC_INTERVAL_SEC = 30;
const MIN_SYNC_INTERVAL_SEC = 5;
const MAX_SYNC_INTERVAL_SEC = 2_147_483;
const FALSE_FLAGS = ["false", "0", "no", "off"];
const TRUE_FLAGS = ["true", "1", "yes", "on"];
const DEFAULT_IGNORE_LIST = ["kuvasz", "kuvasz-db", "kuvafleet"];

export const parseIgnoreList = (raw: string | undefined): RegExp[] => {
  // Only an unset variable falls back to the defaults: an empty value means "ignore nothing".
  const list =
    raw === undefined
      ? DEFAULT_IGNORE_LIST
      : raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
  return list.map((item) => {
    const escaped = item.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i");
  });
};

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

export const parseFlag = (name: string, raw: string | undefined, fallback: boolean): boolean => {
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;

  if (FALSE_FLAGS.includes(value)) return false;
  if (TRUE_FLAGS.includes(value)) return true;

  console.warn(`[kuvafleet] Ignoring ${name}="${raw}"; using ${fallback}.`);
  return fallback;
};

export const loadConfig = (): FleetConfig => {
  const kuvaszUrl = process.env.KUVASZ_URL?.trim() || "http://kuvasz:8080";
  const kuvaszApiKey = process.env.KUVASZ_API_KEY?.trim();

  if (!kuvaszApiKey) {
    console.error("[kuvafleet] Missing required env: KUVASZ_API_KEY must be provided.");
    process.exit(1);
  }

  return {
    kuvaszUrl,
    kuvaszApiKey,
    kuvaszDockerHost: process.env.KUVASZ_DOCKER_HOST?.trim() || "local",
    dockerSocket: process.env.DOCKER_SOCKET || "/var/run/docker.sock",
    syncIntervalMs: parseIntervalSec(process.env.SYNC_INTERVAL) * 1000,
    autoDeregister: parseFlag("AUTO_DEREGISTER", process.env.AUTO_DEREGISTER, true),
    defaultGroup: process.env.DEFAULT_GROUP || "Standalone",
    ignorePatterns: parseIgnoreList(process.env.IGNORE_CONTAINERS),
    skipBuildx: parseFlag("SKIP_BUILDX", process.env.SKIP_BUILDX, true),
    skipSablier: parseFlag("SKIP_SABLIER", process.env.SKIP_SABLIER, true),
    metricsHistoryEnabled: parseFlag("METRICS_HISTORY_ENABLED", process.env.METRICS_HISTORY_ENABLED, false),
    restartAlertEnabled: parseFlag("RESTART_ALERT_ENABLED", process.env.RESTART_ALERT_ENABLED, true),
  };
};
