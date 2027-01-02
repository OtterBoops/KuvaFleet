import http from "node:http";
import { parseIntegrationsList, parseOptionalFlag } from "./config.js";
import { ContainerInfo, FleetConfig } from "./types.js";

const MIN_LABEL_INTERVAL_SEC = 5;
const MAX_LABEL_INTERVAL_SEC = 2_147_483;
const DEFAULT_TCP_PORT = 2375;
const DEFAULT_HTTP_PORT = 80;
const MAX_INT32 = 2_147_483_647;
const DEFAULT_EVENT_INITIAL_DELAY_MS = 1000;
const DEFAULT_EVENT_MAX_DELAY_MS = 30_000;
const DEFAULT_EVENT_STABLE_RESET_MS = 10_000;
const EVENT_FILTERS = encodeURIComponent(JSON.stringify({ type: ["container"], event: ["start", "die", "destroy"] }));

export type DockerTarget = { socketPath: string } | { hostname: string; port: number };

export const parseDockerTarget = (endpoint: string): DockerTarget => {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    throw new Error("Docker endpoint must not be empty.");
  }

  if (!trimmed.includes("://")) {
    return { socketPath: trimmed };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Docker endpoint URL: "${endpoint}"`);
  }

  if (parsed.protocol === "unix:") {
    if (parsed.hostname) {
      throw new Error(`Invalid unix:// Docker endpoint "${endpoint}": expected unix:///path/to/docker.sock`);
    }
    let socketPath: string;
    try {
      socketPath = decodeURIComponent(parsed.pathname);
    } catch {
      throw new Error(`Invalid unix:// Docker endpoint "${endpoint}": invalid percent-encoding`);
    }
    if (!socketPath || socketPath === "/") {
      throw new Error(`Invalid unix:// Docker endpoint "${endpoint}": missing socket path`);
    }
    return { socketPath };
  }

  if (parsed.protocol === "tcp:" || parsed.protocol === "http:") {
    if (parsed.username || parsed.password) {
      throw new Error(`Invalid ${parsed.protocol}// Docker endpoint "${endpoint}": credentials in URL are not supported`);
    }
    if (parsed.pathname && parsed.pathname !== "/") {
      throw new Error(`Invalid ${parsed.protocol}// Docker endpoint "${endpoint}": URL paths are not supported`);
    }
    if (parsed.search || parsed.hash) {
      throw new Error(`Invalid ${parsed.protocol}// Docker endpoint "${endpoint}": query strings and fragments are not supported`);
    }
    const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
    if (!hostname) {
      throw new Error(`Invalid ${parsed.protocol}// Docker endpoint "${endpoint}": missing hostname`);
    }
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "tcp:" ? DEFAULT_TCP_PORT : DEFAULT_HTTP_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid ${parsed.protocol}// Docker endpoint "${endpoint}": invalid port`);
    }
    return { hostname, port };
  }

  throw new Error(
    `Unsupported Docker endpoint scheme "${parsed.protocol}" in "${endpoint}" (supported: unix://, tcp://, http://, or a socket path)`,
  );
};

export interface DockerContainerEvent {
  status: string;
  id: string;
  name?: string;
  time?: number;
}

export interface EventStreamHandle {
  stop(): void;
}

export interface EventStreamOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  stableResetMs?: number;
  onReconnect?: () => void;
}

interface RawDockerEvent {
  status?: unknown;
  Action?: unknown;
  id?: unknown;
  time?: unknown;
  Actor?: {
    ID?: unknown;
    Attributes?: {
      name?: unknown;
    };
  };
}

interface RawContainer {
  Names?: string[];
  Image?: string;
  State?: string;
  Status?: string;
  Labels?: Record<string, string>;
}

export const imageRepositoryName = (image: string): string => {
  const withoutDigest = image.split("@")[0];
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  const repository = lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
  return repository.slice(repository.lastIndexOf("/") + 1);
};

export const isBuildxContainer = (name: string, image: string): boolean =>
  name.startsWith("buildx_buildkit_") || (Boolean(image) && imageRepositoryName(image) === "buildkit");

export const isCleanExitedContainer = (state?: string, status?: string): boolean =>
  typeof state === "string" &&
  state.trim().toLowerCase() === "exited" &&
  typeof status === "string" &&
  /^exited\s*\(0\)(?:\s|$)/i.test(status.trim());

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface DockerClientOptions {
  requestTimeoutMs?: number;
}

export class DockerClient {
  private readonly target: DockerTarget;
  private readonly requestTimeoutMs: number;

  constructor(endpoint: string, options: DockerClientOptions = {}) {
    this.target = parseDockerTarget(endpoint);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private requestOptions(path: string, extra: http.RequestOptions = {}): http.RequestOptions {
    return {
      ...this.target,
      path,
      method: "GET",
      agent: false,
      ...extra,
    };
  }

  public getContainers(config: FleetConfig): Promise<ContainerInfo[]> {
    return new Promise((resolve, reject) => {
      const req = http.request(this.requestOptions("/containers/json?all=1", { timeout: this.requestTimeoutMs }), (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("error", reject);
        res.on("aborted", () => reject(new Error("Docker response aborted")));
        res.on("close", () => {
          if (!res.complete) reject(new Error("Docker response closed before the body finished"));
        });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            return reject(new Error(`Docker API HTTP ${res.statusCode}: ${body}`));
          }
          try {
            const rawList: unknown = JSON.parse(body);
            if (!Array.isArray(rawList)) {
              return reject(new Error("Docker API returned a non-array containers response"));
            }
            const containers: ContainerInfo[] = [];

            for (const raw of rawList) {
              if (!raw || typeof raw !== "object") continue;
              const item = raw as RawContainer;
              const firstName = Array.isArray(item.Names) ? item.Names[0] : undefined;
              const name = typeof firstName === "string" ? firstName.replace(/^\//, "") : "";
              if (!name) continue;

              const labels = item.Labels || {};
              const ignoreFlag = parseOptionalFlag(labels["kuvafleet.ignore"]);
              const explicitIgnore = ignoreFlag === true;
              const explicitInclude = ignoreFlag === false;
              const isSablier = labels["sablier.enable"]?.trim().toLowerCase() === "true" && !explicitInclude;
              const matchesPattern = !explicitInclude && config.ignorePatterns.some((p) => p.test(name));
              const isBuildx = !explicitInclude && isBuildxContainer(name, typeof item.Image === "string" ? item.Image : "");

              const rawInterval = labels["kuvafleet.interval"]?.trim();
              const parsedInterval = rawInterval && /^\d+$/.test(rawInterval) ? Number(rawInterval) : NaN;
              const interval =
                Number.isFinite(parsedInterval) && parsedInterval >= 1
                  ? Math.min(MAX_LABEL_INTERVAL_SEC, Math.max(MIN_LABEL_INTERVAL_SEC, parsedInterval))
                  : undefined;

              const rawIntegrations = labels["kuvafleet.integrations"];
              const integrations = rawIntegrations !== undefined ? parseIntegrationsList(rawIntegrations) : undefined;

              const rawFailureThreshold = labels["kuvafleet.failure-threshold"]?.trim();
              const parsedFailureThreshold = rawFailureThreshold && /^\d+$/.test(rawFailureThreshold) ? Number(rawFailureThreshold) : NaN;
              const failureCountThreshold =
                Number.isFinite(parsedFailureThreshold) && parsedFailureThreshold >= 1
                  ? Math.min(MAX_INT32, parsedFailureThreshold)
                  : undefined;

              const rawTimeoutMs = labels["kuvafleet.timeout-ms"]?.trim();
              const parsedTimeoutMs = rawTimeoutMs && /^\d+$/.test(rawTimeoutMs) ? Number(rawTimeoutMs) : NaN;
              const timeoutMs = Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs >= 1 ? Math.min(MAX_INT32, parsedTimeoutMs) : undefined;

              const metricsHistoryEnabled = parseOptionalFlag(labels["kuvafleet.metrics"]);
              const restartAlertEnabled = parseOptionalFlag(labels["kuvafleet.restart-alert"]);

              const composeProject = labels["com.docker.compose.project"]?.trim() || undefined;
              const groupName = labels["kuvafleet.group"]?.trim() || composeProject || config.defaultGroup;
              const matchesGroupPattern =
                !explicitInclude &&
                config.ignoreGroupPatterns.some((p) => p.test(groupName) || (composeProject !== undefined && p.test(composeProject)));
              const skipIfUnmonitored = config.skipExitedClean && isCleanExitedContainer(item.State, item.Status) && !explicitInclude;
              const customName = labels["kuvafleet.name"]?.trim() || undefined;

              containers.push({
                name,
                ignored:
                  explicitIgnore ||
                  (config.skipSablier && isSablier) ||
                  matchesPattern ||
                  matchesGroupPattern ||
                  (config.skipBuildx && isBuildx),
                skipIfUnmonitored,
                groupName,
                customName,
                interval,
                integrations,
                failureCountThreshold,
                timeoutMs,
                metricsHistoryEnabled,
                restartAlertEnabled,
              });
            }

            resolve(containers);
          } catch (err) {
            reject(err);
          }
        });
      });

      req.on("timeout", () => {
        const label = this.requestTimeoutMs % 1000 === 0 ? `${this.requestTimeoutMs / 1000}s` : `${this.requestTimeoutMs}ms`;
        req.destroy(new Error(`Docker API request timed out after ${label}`));
      });
      req.on("error", reject);
      req.end();
    });
  }

  public watchContainerEvents(onEvent: (event: DockerContainerEvent) => void, options: EventStreamOptions = {}): EventStreamHandle {
    const initialDelayMs = options.initialDelayMs ?? DEFAULT_EVENT_INITIAL_DELAY_MS;
    const maxDelayMs = options.maxDelayMs ?? DEFAULT_EVENT_MAX_DELAY_MS;
    const stableResetMs = options.stableResetMs ?? DEFAULT_EVENT_STABLE_RESET_MS;

    let stopped = false;
    let hasConnected = false;
    let reconnectDelay = initialDelayMs;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let stableTimer: NodeJS.Timeout | null = null;
    let activeReq: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const clearTimers = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (stableTimer) {
        clearTimeout(stableTimer);
        stableTimer = null;
      }
    };

    const scheduleReconnect = (reason: string) => {
      if (stopped) return;
      clearTimers();
      const delay = reconnectDelay;
      reconnectDelay = Math.min(maxDelayMs, reconnectDelay * 2);
      console.warn(`[kuvafleet] ${reason}. Reconnecting event stream in ${delay}ms...`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const processEventLine = (line: string) => {
      if (stopped) return;
      const trimmed = line.trim();
      if (!trimmed) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        console.warn("[kuvafleet] Skipping malformed Docker event line:", err instanceof Error ? err.message : err);
        return;
      }

      if (!parsed || typeof parsed !== "object") {
        console.warn("[kuvafleet] Skipping non-object Docker event line.");
        return;
      }

      const raw = parsed as RawDockerEvent;
      const status = typeof raw.status === "string" ? raw.status : typeof raw.Action === "string" ? raw.Action : "";
      const id = typeof raw.id === "string" ? raw.id : typeof raw.Actor?.ID === "string" ? raw.Actor.ID : "";
      if (!status || !id) {
        console.warn("[kuvafleet] Skipping Docker event missing status or id.");
        return;
      }

      const rawName = raw.Actor?.Attributes?.name;
      const name = typeof rawName === "string" && rawName.trim() ? rawName.trim().replace(/^\//, "") : undefined;
      const time = typeof raw.time === "number" ? raw.time : undefined;

      reconnectDelay = initialDelayMs;
      onEvent({ status, id, name, time });
    };

    const connect = () => {
      if (stopped) return;
      let settled = false;

      const settle = (reason: string) => {
        if (settled || stopped) return;
        settled = true;
        activeReq = null;
        activeRes = null;
        scheduleReconnect(reason);
      };

      const req = http.request(this.requestOptions(`/events?filters=${EVENT_FILTERS}`), (res) => {
        if (stopped) {
          res.destroy();
          return;
        }
        activeRes = res;

        if (res.statusCode && res.statusCode >= 400) {
          const status = res.statusCode;
          res.resume();
          settle(`Docker events API HTTP ${status}`);
          return;
        }

        if (hasConnected) {
          options.onReconnect?.();
        }
        hasConnected = true;

        stableTimer = setTimeout(() => {
          stableTimer = null;
          if (!stopped && !settled) {
            reconnectDelay = initialDelayMs;
          }
        }, stableResetMs);

        res.setEncoding("utf8");
        let buffer = "";

        res.on("data", (chunk: string) => {
          if (stopped || settled) return;
          buffer += chunk;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (stopped || settled) return;
            processEventLine(line);
          }
        });

        res.on("error", (err) => settle(`Docker events stream error: ${err.message}`));
        res.on("aborted", () => settle("Docker events stream aborted"));
        res.on("end", () => {
          if (stopped || settled) return;
          processEventLine(buffer);
          buffer = "";
          settle("Docker events stream ended");
        });
        res.on("close", () => settle("Docker events stream closed"));
      });

      activeReq = req;
      if ("hostname" in this.target) {
        req.on("socket", (socket) => {
          socket.setKeepAlive(true, 30_000);
        });
      }
      req.on("error", (err) => settle(`Docker events request error: ${err.message}`));
      req.on("close", () => {
        if (!activeRes) settle("Docker events request closed");
      });
      req.end();
    };

    connect();

    return {
      stop() {
        if (stopped) return;
        stopped = true;
        clearTimers();
        const res = activeRes;
        const req = activeReq;
        activeRes = null;
        activeReq = null;
        res?.destroy();
        req?.destroy();
      },
    };
  }
}
