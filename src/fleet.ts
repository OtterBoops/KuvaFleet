import { ContainerInfo, FleetConfig, KuvaszDockerMonitor, MonitorPatch } from "./types.js";

export const MANAGED_BY_VALUE = "kuvafleet";
export const MIN_INTERVAL_SEC = 5;
export const DEFAULT_INTERVAL_SEC = 60;

export interface MonitorPayloadInput {
  container: string;
  displayName?: string;
  dockerHost: string;
  category: string;
  interval?: number;
  metricsHistoryEnabled: boolean;
  restartAlertEnabled: boolean;
  integrations?: string[];
  failureCountThreshold?: number;
  timeoutMs?: number;
}

export interface MonitorPayload {
  name: string;
  dockerHost: string;
  container: string;
  category: string;
  uptimeCheckInterval: number;
  enabled: true;
  metricsHistoryEnabled: boolean;
  restartAlertEnabled: boolean;
  integrations?: string[];
  failureCountThreshold?: number;
  timeoutMs?: number;
  metaValues: { managedBy: string };
}

export const buildMonitorPayload = (input: MonitorPayloadInput): MonitorPayload => ({
  name: input.displayName || input.container,
  dockerHost: input.dockerHost,
  container: input.container,
  category: input.category,
  uptimeCheckInterval: Math.max(MIN_INTERVAL_SEC, input.interval ?? DEFAULT_INTERVAL_SEC),
  enabled: true,
  metricsHistoryEnabled: input.metricsHistoryEnabled,
  restartAlertEnabled: input.restartAlertEnabled,
  ...(input.integrations !== undefined ? { integrations: input.integrations } : {}),
  ...(input.failureCountThreshold !== undefined ? { failureCountThreshold: Math.max(1, input.failureCountThreshold) } : {}),
  ...(input.timeoutMs !== undefined ? { timeoutMs: Math.max(1, input.timeoutMs) } : {}),
  metaValues: { managedBy: MANAGED_BY_VALUE },
});

export const isManagedMonitor = (monitor: KuvaszDockerMonitor): boolean => monitor.metaValues?.managedBy === MANAGED_BY_VALUE;

export type SyncPlanConfig = Pick<
  FleetConfig,
  | "kuvaszDockerHost"
  | "defaultInterval"
  | "defaultIntegrations"
  | "failureCountThreshold"
  | "timeoutMs"
  | "metricsHistoryEnabled"
  | "restartAlertEnabled"
>;

export interface StaleMonitor {
  id: number;
  container: string;
}

export interface MonitorUpdate {
  id: number;
  container: string;
  patch: MonitorPatch;
}

export interface SyncPlan {
  monitored: Set<string>;
  stale: StaleMonitor[];
  toUpdate: MonitorUpdate[];
}

const sameStringSet = (a: string[], b: string[]): boolean => {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
};

export const diffMonitor = (monitor: KuvaszDockerMonitor, container: ContainerInfo, config: SyncPlanConfig): MonitorPatch | null => {
  const desired = buildMonitorPayload({
    container: container.name,
    displayName: container.customName,
    dockerHost: config.kuvaszDockerHost,
    category: container.groupName,
    interval: container.interval ?? config.defaultInterval,
    metricsHistoryEnabled: container.metricsHistoryEnabled ?? config.metricsHistoryEnabled,
    restartAlertEnabled: container.restartAlertEnabled ?? config.restartAlertEnabled,
    integrations: container.integrations ?? config.defaultIntegrations,
    failureCountThreshold: container.failureCountThreshold ?? config.failureCountThreshold,
    timeoutMs: container.timeoutMs ?? config.timeoutMs,
  });

  const patch: MonitorPatch = {};

  if (monitor.name !== desired.name) {
    patch.name = desired.name;
  }
  if ((monitor.category ?? null) !== desired.category) {
    patch.category = desired.category;
  }
  if (monitor.uptimeCheckInterval !== undefined && monitor.uptimeCheckInterval !== desired.uptimeCheckInterval) {
    patch.uptimeCheckInterval = desired.uptimeCheckInterval;
  }
  if (monitor.metricsHistoryEnabled !== undefined && monitor.metricsHistoryEnabled !== desired.metricsHistoryEnabled) {
    patch.metricsHistoryEnabled = desired.metricsHistoryEnabled;
  }
  if (monitor.restartAlertEnabled !== undefined && monitor.restartAlertEnabled !== desired.restartAlertEnabled) {
    patch.restartAlertEnabled = desired.restartAlertEnabled;
  }
  if (
    desired.integrations !== undefined &&
    monitor.integrations !== undefined &&
    !sameStringSet(monitor.integrations, desired.integrations)
  ) {
    patch.integrations = desired.integrations;
  }
  if (
    desired.failureCountThreshold !== undefined &&
    monitor.failureCountThreshold !== undefined &&
    monitor.failureCountThreshold !== desired.failureCountThreshold
  ) {
    patch.failureCountThreshold = desired.failureCountThreshold;
  }
  if (desired.timeoutMs !== undefined && monitor.timeoutMs !== undefined && monitor.timeoutMs !== desired.timeoutMs) {
    patch.timeoutMs = desired.timeoutMs;
  }

  return Object.keys(patch).length > 0 ? patch : null;
};

export const planMonitorSync = (monitors: KuvaszDockerMonitor[], activeContainers: ContainerInfo[], config: SyncPlanConfig): SyncPlan => {
  const activeByName = new Map<string, ContainerInfo>();
  for (const container of activeContainers) {
    if (!activeByName.has(container.name)) {
      activeByName.set(container.name, container);
    }
  }

  const monitored = new Set<string>();
  const stale: StaleMonitor[] = [];
  const toUpdate: MonitorUpdate[] = [];
  const matchedByContainer = new Map<string, KuvaszDockerMonitor[]>();

  for (const monitor of monitors) {
    if (monitor.dockerHost !== config.kuvaszDockerHost || !monitor.container) continue;

    const container = monitor.container;
    const desiredContainer = activeByName.get(container);
    // Only monitors KuvaFleet created are destroyed or updated. A hand-made monitor stays where the user put it.
    if (!desiredContainer) {
      if (isManagedMonitor(monitor)) stale.push({ id: monitor.id, container });
      continue;
    }

    const group = matchedByContainer.get(container);
    if (group) {
      group.push(monitor);
    } else {
      matchedByContainer.set(container, [monitor]);
    }
  }

  for (const [container, group] of matchedByContainer) {
    monitored.add(container);
    const desiredContainer = activeByName.get(container)!;
    const hasHandMade = group.some((m) => !isManagedMonitor(m));
    const managedMonitors = group.filter(isManagedMonitor).sort((a, b) => a.id - b.id);

    if (hasHandMade) {
      for (const dup of managedMonitors) {
        stale.push({ id: dup.id, container });
      }
      continue;
    }

    const [primary, ...duplicates] = managedMonitors;
    if (primary) {
      const patch = diffMonitor(primary, desiredContainer, config);
      if (patch) toUpdate.push({ id: primary.id, container, patch });
    }
    for (const dup of duplicates) {
      stale.push({ id: dup.id, container });
    }
  }

  return { monitored, stale, toUpdate };
};
