import { planMonitorSync } from "./fleet.js";
import { DockerHostNotConfiguredError, isFatalKuvaszError } from "./kuvasz.js";
import { ContainerInfo, FleetConfig, KuvaszDockerMonitor, MonitorPatch } from "./types.js";

const DEFAULT_VERIFY_MAX_ATTEMPTS = 5;
const DEFAULT_VERIFY_INITIAL_DELAY_MS = 1000;

export interface DockerSource {
  getContainers(config: FleetConfig): Promise<ContainerInfo[]>;
}

export interface KuvaszTarget {
  verifyDockerHost(): Promise<void>;
  getMonitors(): Promise<KuvaszDockerMonitor[]>;
  addMonitor(container: ContainerInfo): Promise<number | null>;
  updateMonitor(monitorId: number, patch: MonitorPatch, container?: string): Promise<boolean>;
  deleteMonitor(monitorId: number, container: string): Promise<boolean>;
}

export interface VerifyRetryOptions {
  maxAttempts?: number;
  initialDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const isNonRetryableVerifyError = (err: unknown): boolean => isFatalKuvaszError(err) || err instanceof DockerHostNotConfiguredError;

export const verifyDockerHostWithRetry = async (verify: () => Promise<void>, options: VerifyRetryOptions = {}): Promise<void> => {
  const maxAttempts = options.maxAttempts ?? DEFAULT_VERIFY_MAX_ATTEMPTS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_VERIFY_INITIAL_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const { signal } = options;

  let delayMs = initialDelayMs;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Aborted");
    }
    try {
      await verify();
      return;
    } catch (err) {
      if (signal?.aborted || isNonRetryableVerifyError(err) || attempt >= maxAttempts) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[kuvafleet] Kuvasz startup check failed (attempt ${attempt}/${maxAttempts}): ${msg}. Retrying in ${delayMs}ms...`);
      await sleep(delayMs, signal);
      delayMs *= 2;
    }
  }
};

export const createSyncFleet = (config: FleetConfig, docker: DockerSource, kuvasz: KuvaszTarget) => {
  let inFlight: Promise<void> | null = null;
  let pendingResync = false;
  let cancelled = false;

  const executeOnce = async (): Promise<void> => {
    try {
      const containers = await docker.getContainers(config);
      const activeContainers = containers.filter((c) => !c.ignored);

      const existingMonitors = await kuvasz.getMonitors();
      const plan = planMonitorSync(existingMonitors, activeContainers, config);

      if (config.autoDeregister) {
        for (const stale of plan.stale) {
          await kuvasz.deleteMonitor(stale.id, stale.container);
        }
      }

      for (const update of plan.toUpdate) {
        await kuvasz.updateMonitor(update.id, update.patch, update.container);
      }

      for (const c of activeContainers) {
        if (plan.monitored.has(c.name) || c.skipIfUnmonitored) continue;
        const monId = await kuvasz.addMonitor(c);
        if (monId !== null) plan.monitored.add(c.name);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isFatalKuvaszError(err)) {
        console.error(`[kuvafleet] Sync aborted: ${msg}`);
      } else {
        console.error(`[kuvafleet] Sync error: ${msg}`);
      }
    }
  };

  const syncFleet = (): Promise<void> => {
    if (cancelled) return Promise.resolve();
    if (inFlight) {
      pendingResync = true;
      return inFlight;
    }

    const run = (async () => {
      try {
        do {
          pendingResync = false;
          await executeOnce();
        } while (pendingResync && !cancelled);
      } finally {
        pendingResync = false;
        inFlight = null;
      }
    })();

    inFlight = run;
    return run;
  };

  const cancelPending = () => {
    cancelled = true;
    pendingResync = false;
  };

  return { syncFleet, getInFlight: () => inFlight, cancelPending };
};

export interface DebouncedSync {
  trigger(): void;
  stop(): void;
}

export const createDebouncedSync = (
  syncFleet: () => Promise<void>,
  debounceMs: number,
  maxWaitMs: number = Math.max(debounceMs * 5, 10_000),
): DebouncedSync => {
  let timer: NodeJS.Timeout | null = null;
  let firstTriggerAt: number | null = null;
  let stopped = false;

  return {
    trigger() {
      if (stopped) return;
      const now = Date.now();
      if (firstTriggerAt === null) firstTriggerAt = now;
      const remainingCapMs = Math.max(0, firstTriggerAt + maxWaitMs - now);
      const delay = Math.min(debounceMs, remainingCapMs);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        firstTriggerAt = null;
        if (!stopped) void syncFleet();
      }, delay);
    },
    stop() {
      stopped = true;
      firstTriggerAt = null;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
};
