import { buildMonitorPayload, DEFAULT_INTERVAL_SEC, MIN_INTERVAL_SEC, MonitorPayload, MonitorPayloadInput } from "./fleet.js";
import { ContainerInfo, FleetConfig, KuvaszDockerHost, KuvaszDockerMonitor, MonitorPatch } from "./types.js";

const REQUEST_TIMEOUT_MS = 10000;

export { buildMonitorPayload, DEFAULT_INTERVAL_SEC, MIN_INTERVAL_SEC, type MonitorPayload, type MonitorPayloadInput };

export class KuvaszApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
  ) {
    super(`Kuvasz API HTTP ${status}: ${body}`);
    this.name = "KuvaszApiError";
  }
}

export class DockerHostNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerHostNotConfiguredError";
  }
}

export const isFatalKuvaszError = (err: unknown): boolean =>
  err instanceof KuvaszApiError && (err.status === 401 || err.status === 403 || err.status === 405);

export interface KuvaszClientOptions {
  requestTimeoutMs?: number;
}

export class KuvaszClient {
  private readonly requestTimeoutMs: number;

  constructor(
    private config: FleetConfig,
    options: KuvaszClientOptions = {},
  ) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T | null> {
    const base = this.config.kuvaszUrl.replace(/\/+$/, "");
    const headers: Record<string, string> = { "X-API-KEY": this.config.kuvaszApiKey };
    if (init.method === "POST" || init.method === "PATCH") headers["Content-Type"] = "application/json";

    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = init.signal ? AbortSignal.any([timeoutSignal, init.signal]) : timeoutSignal;

    const res = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal,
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

  public async verifyDockerHost(signal?: AbortSignal): Promise<void> {
    const body = await this.request<KuvaszDockerHost[]>("/api/v2/docker-hosts", signal ? { signal } : {});
    if (!Array.isArray(body)) {
      throw new Error("Kuvasz API returned a non-array docker-hosts response");
    }
    const name = this.config.kuvaszDockerHost;
    if (!body.some((host) => host.name === name)) {
      const names = body.map((host) => host.name);
      throw new DockerHostNotConfiguredError(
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

  public async updateMonitor(monitorId: number, patch: MonitorPatch, container?: string): Promise<boolean> {
    const label = container ? `'${container}' (id: ${monitorId})` : `id: ${monitorId}`;
    const fields = Object.keys(patch).join(", ");
    try {
      await this.request(`/api/v2/docker-monitors/${monitorId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      console.log(`[kuvafleet] ~ Updated monitor ${label} (${fields})`);
      return true;
    } catch (err) {
      if (isFatalKuvaszError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[kuvafleet] ! Failed to update ${label}: ${msg}`);
      return false;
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
