export interface ContainerInfo {
  name: string;
  ignored: boolean;
  skipIfUnmonitored?: boolean;
  groupName: string;
  customName?: string;
  interval?: number;
  integrations?: string[];
  failureCountThreshold?: number;
  timeoutMs?: number;
  metricsHistoryEnabled?: boolean;
  restartAlertEnabled?: boolean;
}

export interface KuvaszDockerHost {
  name: string;
  url?: string;
  authMethod?: string;
  apiVersion?: string | null;
}

export interface KuvaszDockerMonitor {
  id: number;
  name: string;
  displayName?: string | null;
  dockerHost: string;
  container: string;
  category?: string | null;
  uptimeCheckInterval?: number;
  metricsHistoryEnabled?: boolean;
  restartAlertEnabled?: boolean;
  integrations?: string[];
  failureCountThreshold?: number;
  timeoutMs?: number;
  metaValues?: Record<string, string>;
}

export interface MonitorPatch {
  name?: string;
  category?: string;
  uptimeCheckInterval?: number;
  metricsHistoryEnabled?: boolean;
  restartAlertEnabled?: boolean;
  integrations?: string[];
  failureCountThreshold?: number;
  timeoutMs?: number;
}

export interface FleetConfig {
  kuvaszUrl: string;
  kuvaszApiKey: string;
  kuvaszDockerHost: string;
  dockerSocket: string;
  syncIntervalMs: number;
  autoDeregister: boolean;
  defaultGroup: string;
  defaultInterval: number;
  defaultIntegrations?: string[];
  failureCountThreshold?: number;
  timeoutMs?: number;
  ignorePatterns: RegExp[];
  ignoreGroupPatterns: RegExp[];
  skipBuildx: boolean;
  skipSablier: boolean;
  skipExitedClean: boolean;
  metricsHistoryEnabled: boolean;
  restartAlertEnabled: boolean;
  eventsEnabled: boolean;
  eventDebounceMs: number;
}
