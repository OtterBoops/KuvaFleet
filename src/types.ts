export interface ContainerInfo {
  name: string;
  ignored: boolean;
  groupName: string;
  customName?: string;
  interval?: number;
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
  dockerHost: string;
  container: string;
  category?: string | null;
  uptimeCheckInterval?: number;
  metaValues?: Record<string, string>;
}

export interface FleetConfig {
  kuvaszUrl: string;
  kuvaszApiKey: string;
  kuvaszDockerHost: string;
  dockerSocket: string;
  syncIntervalMs: number;
  autoDeregister: boolean;
  defaultGroup: string;
  ignorePatterns: RegExp[];
  skipBuildx: boolean;
  skipSablier: boolean;
  metricsHistoryEnabled: boolean;
  restartAlertEnabled: boolean;
  eventsEnabled: boolean;
  eventDebounceMs: number;
}
