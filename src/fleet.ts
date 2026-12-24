import { KuvaszDockerMonitor } from "./types.js";

export const MANAGED_BY_VALUE = "kuvafleet";

export const isManagedMonitor = (monitor: KuvaszDockerMonitor): boolean => monitor.metaValues?.managedBy === MANAGED_BY_VALUE;

export interface StaleMonitor {
  id: number;
  container: string;
}

export interface SyncPlan {
  monitored: Set<string>;
  stale: StaleMonitor[];
}

export const planMonitorSync = (monitors: KuvaszDockerMonitor[], activeNames: Set<string>, dockerHost: string): SyncPlan => {
  const monitored = new Set<string>();
  const stale: StaleMonitor[] = [];

  for (const monitor of monitors) {
    if (monitor.dockerHost !== dockerHost || !monitor.container) continue;

    const container = monitor.container;
    // Only monitors KuvaFleet created are destroyed. A hand-made monitor for a container that is gone,
    // stopped or ignored stays where the user put it.
    if (!activeNames.has(container)) {
      if (isManagedMonitor(monitor)) stale.push({ id: monitor.id, container });
      continue;
    }

    monitored.add(container);
  }

  return { monitored, stale };
};
