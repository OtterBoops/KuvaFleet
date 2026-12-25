import { loadConfig } from "./config.js";
import { DockerClient, EventStreamHandle } from "./docker.js";
import { KuvaszClient } from "./kuvasz.js";
import { createDebouncedSync, createSyncFleet, verifyDockerHostWithRetry } from "./sync.js";

const SHUTDOWN_GRACE_MS = 5000;

const main = async () => {
  console.log(
    "------------------------------------------------\n KuvaFleet - Zero-Touch Docker Monitoring\n https://github.com/OtterBoops/KuvaFleet\n------------------------------------------------",
  );

  const config = loadConfig();
  const docker = new DockerClient(config.dockerSocket);
  const kuvasz = new KuvaszClient(config);

  await verifyDockerHostWithRetry(() => kuvasz.verifyDockerHost());

  const { syncFleet, getInFlight, cancelPending } = createSyncFleet(config, docker, kuvasz);
  const debouncedSync = createDebouncedSync(syncFleet, config.eventDebounceMs);

  await syncFleet();
  const timer = setInterval(() => void syncFleet(), config.syncIntervalMs);

  let eventsWatcher: EventStreamHandle | null = null;
  if (config.eventsEnabled) {
    eventsWatcher = docker.watchContainerEvents((event) => {
      const label = event.name ?? event.id.slice(0, 12);
      console.log(`[kuvafleet] Container event: ${event.status} ${label}`);
      debouncedSync.trigger();
    });
  }

  let shuttingDown = false;
  const shutdown = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[kuvafleet] Received ${sig}. Exiting...`);
    clearInterval(timer);
    eventsWatcher?.stop();
    debouncedSync.stop();
    cancelPending();

    const pending = getInFlight();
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
};

main().catch((err) => {
  console.error("[kuvafleet] Fatal startup error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
