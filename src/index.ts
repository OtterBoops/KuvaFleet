import { loadConfig } from "./config.js";
import { DockerClient, DockerContainerEvent, EventStreamHandle, EventStreamOptions } from "./docker.js";
import { KuvaszClient } from "./kuvasz.js";
import { createDebouncedSync, createSyncFleet, DebouncedSync, DockerSource, KuvaszTarget, verifyDockerHostWithRetry } from "./sync.js";
import { FleetConfig } from "./types.js";

const SHUTDOWN_GRACE_MS = 5000;

export interface MainProcess {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  exit(code: number): unknown;
}

export interface MainDockerClient extends DockerSource {
  watchContainerEvents(onEvent: (event: DockerContainerEvent) => void, options?: EventStreamOptions): EventStreamHandle;
}

export interface MainKuvaszClient extends KuvaszTarget {
  verifyDockerHost(signal?: AbortSignal): Promise<void>;
}

export interface RunMainDeps {
  loadConfig: () => FleetConfig;
  createDockerClient: (socket: string) => MainDockerClient;
  createKuvaszClient: (config: FleetConfig) => MainKuvaszClient;
  verifyDockerHostWithRetry: typeof verifyDockerHostWithRetry;
  createSyncFleet: typeof createSyncFleet;
  createDebouncedSync: typeof createDebouncedSync;
  proc: MainProcess;
  shutdownGraceMs: number;
}

export const runMain = async (overrides: Partial<RunMainDeps> = {}): Promise<void> => {
  const deps: RunMainDeps = {
    loadConfig,
    createDockerClient: (socket) => new DockerClient(socket),
    createKuvaszClient: (config) => new KuvaszClient(config),
    verifyDockerHostWithRetry,
    createSyncFleet,
    createDebouncedSync,
    proc: process,
    shutdownGraceMs: SHUTDOWN_GRACE_MS,
    ...overrides,
  };

  console.log(
    "------------------------------------------------\n KuvaFleet - Zero-Touch Docker Monitoring\n https://github.com/OtterBoops/KuvaFleet\n------------------------------------------------",
  );

  const shutdownController = new AbortController();
  let shuttingDown = false;
  let exited = false;
  let timer: NodeJS.Timeout | null = null;
  let eventsWatcher: EventStreamHandle | null = null;
  let debouncedSync: DebouncedSync | null = null;
  let getInFlight: (() => Promise<void> | null) | null = null;
  let cancelPending: (() => void) | null = null;

  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    deps.proc.exit(code);
  };

  const shutdown = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[kuvafleet] Received ${sig}. Exiting...`);
    shutdownController.abort(new Error(`Shutdown requested (${sig})`));
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    eventsWatcher?.stop();
    debouncedSync?.stop();
    cancelPending?.();

    const pending = getInFlight?.() ?? null;
    if (!pending) {
      exitOnce(0);
      return;
    }

    const graceTimer = setTimeout(() => exitOnce(0), deps.shutdownGraceMs);
    graceTimer.unref();
    void pending.finally(() => {
      clearTimeout(graceTimer);
      exitOnce(0);
    });
  };

  deps.proc.on("SIGTERM", () => shutdown("SIGTERM"));
  deps.proc.on("SIGINT", () => shutdown("SIGINT"));

  const config = deps.loadConfig();
  const docker = deps.createDockerClient(config.dockerSocket);
  const kuvasz = deps.createKuvaszClient(config);

  try {
    await deps.verifyDockerHostWithRetry(() => kuvasz.verifyDockerHost(shutdownController.signal), {
      signal: shutdownController.signal,
    });
  } catch (err) {
    if (shuttingDown) return;
    throw err;
  }
  if (shuttingDown) return;

  const syncControl = deps.createSyncFleet(config, docker, kuvasz);
  getInFlight = syncControl.getInFlight;
  cancelPending = syncControl.cancelPending;
  debouncedSync = deps.createDebouncedSync(syncControl.syncFleet, config.eventDebounceMs);

  await syncControl.syncFleet();
  if (shuttingDown) return;

  timer = setInterval(() => void syncControl.syncFleet(), config.syncIntervalMs);

  if (config.eventsEnabled) {
    eventsWatcher = docker.watchContainerEvents(
      (event) => {
        const label = event.name ?? event.id.slice(0, 12);
        console.log(`[kuvafleet] Container event: ${event.status} ${label}`);
        debouncedSync?.trigger();
      },
      {
        onReconnect: () => debouncedSync?.trigger(),
      },
    );
  }
};

if (typeof require !== "undefined" && require.main === module) {
  runMain().catch((err) => {
    console.error("[kuvafleet] Fatal startup error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
