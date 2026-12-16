import { KuvaszDockerMonitor } from "./types.js";

export const MANAGED_BY_VALUE = "kuvafleet";

export const isManagedMonitor = (monitor: KuvaszDockerMonitor): boolean => monitor.metaValues?.managedBy === MANAGED_BY_VALUE;

export interface StaleMonitor {
  id: number;
  container: string;
}

export interface SyncPlan {
  byContainer: Map<string, number>;
  stale: StaleMonitor[];
}

export const planMonitorSync = (monitors: KuvaszDockerMonitor[], activeNames: Set<string>, dockerHost: string): SyncPlan => {
  const byContainer = new Map<string, number>();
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

    byContainer.set(container, monitor.id);
  }

  return { byContainer, stale };
};
