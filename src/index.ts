import { loadConfig } from "./config.js";
import { DockerClient } from "./docker.js";
import { planMonitorSync } from "./fleet.js";
import { KuvaszClient } from "./kuvasz.js";

const main = async () => {
  console.log(
    "------------------------------------------------\n KuvaFleet - Zero-Touch Docker Monitoring\n https://github.com/OtterBoops/KuvaFleet\n------------------------------------------------",
  );

  const config = loadConfig();
  const docker = new DockerClient(config.dockerSocket);
  const kuvasz = new KuvaszClient(config);

  await kuvasz.verifyDockerHost();

  let isSyncing = false;

  const syncFleet = async () => {
    if (isSyncing) return;
    isSyncing = true;

    try {
      const containers = await docker.getContainers(config);
      const activeContainers = containers.filter((c) => !c.ignored);
      const activeNames = new Set(activeContainers.map((c) => c.name));

      const existingMonitors = await kuvasz.getMonitors();
      const plan = planMonitorSync(existingMonitors, activeNames, config.kuvaszDockerHost);

      if (config.autoDeregister) {
        for (const stale of plan.stale) {
          await kuvasz.deleteMonitor(stale.id, stale.container);
        }
      }

      for (const c of activeContainers) {
        if (plan.byContainer.has(c.name)) continue;
        const monId = await kuvasz.addMonitor(c);
        if (monId) plan.byContainer.set(c.name, monId);
      }
    } catch (err: unknown) {
      console.error(`[kuvafleet] Sync error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      isSyncing = false;
    }
  };

  await syncFleet();
  const timer = setInterval(() => void syncFleet(), config.syncIntervalMs);

  const shutdown = (sig: string) => {
    console.log(`[kuvafleet] Received ${sig}. Exiting...`);
    clearInterval(timer);
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
};

main().catch((err) => {
  console.error("[kuvafleet] Fatal startup error:", err);
  process.exit(1);
});
