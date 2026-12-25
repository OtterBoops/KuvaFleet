import http from "node:http";
import { ContainerInfo, FleetConfig } from "./types.js";

const MIN_LABEL_INTERVAL_SEC = 5;
const MAX_LABEL_INTERVAL_SEC = 2_147_483;
const DEFAULT_EVENT_INITIAL_DELAY_MS = 1000;
const DEFAULT_EVENT_MAX_DELAY_MS = 30_000;
const DEFAULT_EVENT_STABLE_RESET_MS = 10_000;
const EVENT_FILTERS = encodeURIComponent(JSON.stringify({ type: ["container"], event: ["start", "die", "destroy"] }));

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

export class DockerClient {
  constructor(private socketPath: string) {}

  public getContainers(config: FleetConfig): Promise<ContainerInfo[]> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { socketPath: this.socketPath, path: "/containers/json?all=1", method: "GET", timeout: 10000, agent: false },
        (res) => {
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
                const ignoreLabel = labels["kuvafleet.ignore"]?.trim().toLowerCase();
                const explicitIgnore = ignoreLabel === "true";
                const explicitInclude = ignoreLabel === "false";
                const isSablier = labels["sablier.enable"]?.trim().toLowerCase() === "true" && !explicitInclude;
                const matchesPattern = config.ignorePatterns.some((p) => p.test(name));
                const isBuildx = isBuildxContainer(name, typeof item.Image === "string" ? item.Image : "");

                const rawInterval = labels["kuvafleet.interval"]?.trim();
                const parsedInterval = rawInterval && /^\d+$/.test(rawInterval) ? Number(rawInterval) : NaN;
                const interval =
                  Number.isFinite(parsedInterval) && parsedInterval >= MIN_LABEL_INTERVAL_SEC
                    ? Math.min(MAX_LABEL_INTERVAL_SEC, parsedInterval)
                    : undefined;

                const groupName = labels["kuvafleet.group"]?.trim() || labels["com.docker.compose.project"]?.trim() || config.defaultGroup;
                const customName = labels["kuvafleet.name"]?.trim() || undefined;

                containers.push({
                  name,
                  ignored: explicitIgnore || (config.skipSablier && isSablier) || matchesPattern || (config.skipBuildx && isBuildx),
                  groupName,
                  customName,
                  interval,
                });
              }

              resolve(containers);
            } catch (err) {
              reject(err);
            }
          });
        },
      );

      req.on("timeout", () => req.destroy(new Error("Docker socket request timed out after 10s")));
      req.on("error", reject);
      req.end();
    });
  }

  public watchContainerEvents(
    onEvent: (event: DockerContainerEvent) => void,
    options: EventStreamOptions = {},
  ): EventStreamHandle {
    const initialDelayMs = options.initialDelayMs ?? DEFAULT_EVENT_INITIAL_DELAY_MS;
    const maxDelayMs = options.maxDelayMs ?? DEFAULT_EVENT_MAX_DELAY_MS;
    const stableResetMs = options.stableResetMs ?? DEFAULT_EVENT_STABLE_RESET_MS;

    let stopped = false;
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

      const req = http.request(
        {
          socketPath: this.socketPath,
          path: `/events?filters=${EVENT_FILTERS}`,
          method: "GET",
          agent: false,
        },
        (res) => {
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
              const trimmed = line.trim();
              if (!trimmed) continue;

              let parsed: unknown;
              try {
                parsed = JSON.parse(trimmed);
              } catch (err) {
                console.warn("[kuvafleet] Skipping malformed Docker event line:", err instanceof Error ? err.message : err);
                continue;
              }

              if (!parsed || typeof parsed !== "object") {
                console.warn("[kuvafleet] Skipping non-object Docker event line.");
                continue;
              }

              const raw = parsed as RawDockerEvent;
              const status =
                typeof raw.status === "string" ? raw.status : typeof raw.Action === "string" ? raw.Action : "";
              const id =
                typeof raw.id === "string" ? raw.id : typeof raw.Actor?.ID === "string" ? raw.Actor.ID : "";
              if (!status || !id) {
                console.warn("[kuvafleet] Skipping Docker event missing status or id.");
                continue;
              }

              const rawName = raw.Actor?.Attributes?.name;
              const name =
                typeof rawName === "string" && rawName.trim() ? rawName.replace(/^\//, "").trim() : undefined;
              const time = typeof raw.time === "number" ? raw.time : undefined;

              reconnectDelay = initialDelayMs;
              onEvent({ status, id, name, time });
            }
          });

          res.on("error", (err) => settle(`Docker events stream error: ${err.message}`));
          res.on("aborted", () => settle("Docker events stream aborted"));
          res.on("end", () => settle("Docker events stream ended"));
          res.on("close", () => settle("Docker events stream closed"));
        },
      );

      activeReq = req;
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
