import { loadConfig } from "./config.js";
import { DockerClient, EventStreamHandle } from "./docker.js";
import { KuvaszClient } from "./kuvasz.js";
import { createDebouncedSync, createSyncFleet, DebouncedSync, verifyDockerHostWithRetry } from "./sync.js";

const SHUTDOWN_GRACE_MS = 5000;

const main = async () => {
  console.log(
    "------------------------------------------------\n KuvaFleet - Zero-Touch Docker Monitoring\n https://github.com/OtterBoops/KuvaFleet\n------------------------------------------------",
  );

  const shutdownController = new AbortController();
  let shuttingDown = false;
  let timer: NodeJS.Timeout | null = null;
  let eventsWatcher: EventStreamHandle | null = null;
  let debouncedSync: DebouncedSync | null = null;
  let getInFlight: (() => Promise<void> | null) | null = null;
  let cancelPending: (() => void) | null = null;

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
      process.exit(0);
    }

    const graceTimer = setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS);
    graceTimer.unref();
    void pending.finally(() => {
      clearTimeout(graceTimer);
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  const config = loadConfig();
  const docker = new DockerClient(config.dockerSocket);
  const kuvasz = new KuvaszClient(config);

  try {
    await verifyDockerHostWithRetry(() => kuvasz.verifyDockerHost(shutdownController.signal), {
      signal: shutdownController.signal,
    });
  } catch (err) {
    if (shuttingDown) return;
    throw err;
  }
  if (shuttingDown) return;

  const syncControl = createSyncFleet(config, docker, kuvasz);
  getInFlight = syncControl.getInFlight;
  cancelPending = syncControl.cancelPending;
  debouncedSync = createDebouncedSync(syncControl.syncFleet, config.eventDebounceMs);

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

main().catch((err) => {
  console.error("[kuvafleet] Fatal startup error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
