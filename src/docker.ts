import http from "node:http";
import { ContainerInfo, FleetConfig } from "./types.js";

const MIN_LABEL_INTERVAL_SEC = 5;
const MAX_LABEL_INTERVAL_SEC = 2_147_483;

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
}
