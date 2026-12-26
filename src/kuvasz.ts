import { MANAGED_BY_VALUE } from "./fleet.js";
import { ContainerInfo, FleetConfig, KuvaszDockerHost, KuvaszDockerMonitor } from "./types.js";

const REQUEST_TIMEOUT_MS = 10000;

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

export class KuvaszApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
  ) {
    super(`Kuvasz API HTTP ${status}: ${body}`);
    this.name = "KuvaszApiError";
  }
}

export const isFatalKuvaszError = (err: unknown): boolean =>
  err instanceof KuvaszApiError && (err.status === 401 || err.status === 403 || err.status === 405);

export class KuvaszClient {
  constructor(private config: FleetConfig) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T | null> {
    const base = this.config.kuvaszUrl.replace(/\/+$/, "");
    const headers: Record<string, string> = { "X-API-KEY": this.config.kuvaszApiKey };
    if (init.method === "POST") headers["Content-Type"] = "application/json";

    const res = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw new KuvaszApiError(res.status, bodyText);
    }
    if (res.status === 204 || !bodyText) return null;
    try {
      return JSON.parse(bodyText) as T;
    } catch {
      const preview = bodyText.slice(0, 120).replace(/\s+/g, " ").trim();
      throw new Error(`Kuvasz API returned non-JSON response (HTTP ${res.status}): ${preview}`);
    }
  }

  public async verifyDockerHost(): Promise<void> {
    const body = await this.request<KuvaszDockerHost[]>("/api/v2/docker-hosts");
    if (!Array.isArray(body)) {
      throw new Error("Kuvasz API returned a non-array docker-hosts response");
    }
    const name = this.config.kuvaszDockerHost;
    if (!body.some((host) => host.name === name)) {
      const names = body.map((host) => host.name);
      throw new Error(
        `Kuvasz Docker host '${name}' is not configured (found: ${names.join(", ") || "none"}). Add it to the docker-hosts section of the Kuvasz configuration.`,
      );
    }
    console.log(`[kuvafleet] Verified Kuvasz Docker host '${name}'`);
  }

  public async getMonitors(): Promise<KuvaszDockerMonitor[]> {
    const body = await this.request<KuvaszDockerMonitor[]>("/api/v2/docker-monitors");
    if (!Array.isArray(body)) {
      throw new Error("Kuvasz API returned a non-array docker-monitors response");
    }
    return body;
  }

  public async addMonitor(container: ContainerInfo): Promise<number | null> {
    const payload = buildMonitorPayload({
      container: container.name,
      displayName: container.customName,
      dockerHost: this.config.kuvaszDockerHost,
      category: container.groupName,
      interval: container.interval ?? this.config.defaultInterval,
      metricsHistoryEnabled: container.metricsHistoryEnabled ?? this.config.metricsHistoryEnabled,
      restartAlertEnabled: container.restartAlertEnabled ?? this.config.restartAlertEnabled,
      integrations: container.integrations ?? this.config.defaultIntegrations,
      failureCountThreshold: container.failureCountThreshold ?? this.config.failureCountThreshold,
      timeoutMs: container.timeoutMs ?? this.config.timeoutMs,
    });

    try {
      const body = await this.request<Partial<KuvaszDockerMonitor>>("/api/v2/docker-monitors", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const id = typeof body?.id === "number" ? body.id : null;
      if (id === null) {
        console.error(`[kuvafleet] ! Failed to add '${container.name}': response did not include a numeric id`);
        return null;
      }
      console.log(`[kuvafleet] + Added monitor for '${container.name}' (id: ${id})`);
      return id;
    } catch (err) {
      if (isFatalKuvaszError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[kuvafleet] ! Failed to add '${container.name}': ${msg}`);
      return null;
    }
  }

  public async deleteMonitor(monitorId: number, container: string): Promise<boolean> {
    try {
      await this.request(`/api/v2/docker-monitors/${monitorId}`, { method: "DELETE" });
      console.log(`[kuvafleet] - Deleted stale monitor '${container}' (id: ${monitorId})`);
      return true;
    } catch (err) {
      if (isFatalKuvaszError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[kuvafleet] ! Failed to delete '${container}' (id: ${monitorId}): ${msg}`);
      return false;
    }
  }
}
