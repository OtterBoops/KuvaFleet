import http from "node:http";
import { ContainerInfo, FleetConfig } from "./types.js";

const MIN_LABEL_INTERVAL_SEC = 5;

interface RawContainer {
  Names: string[];
  Image: string;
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
      const req = http.request({ socketPath: this.socketPath, path: "/containers/json?all=1", method: "GET", timeout: 10000 }, (res) => {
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
            const rawList: RawContainer[] = JSON.parse(body);
            const containers: ContainerInfo[] = [];

            for (const item of rawList) {
              const name = (item.Names[0] || "").replace(/^\//, "");
              if (!name) continue;

              const labels = item.Labels || {};
              const explicitIgnore = labels["kuvafleet.ignore"] === "true";
              const explicitInclude = labels["kuvafleet.ignore"] === "false";
              const isSablier = labels["sablier.enable"] === "true" && !explicitInclude;
              const matchesPattern = config.ignorePatterns.some((p) => p.test(name));
              const isBuildx = isBuildxContainer(name, item.Image);

              const rawInterval = labels["kuvafleet.interval"]?.trim();
              const parsedInterval = rawInterval && /^\d+$/.test(rawInterval) ? Number(rawInterval) : NaN;

              containers.push({
                name,
                ignored: explicitIgnore || (config.skipSablier && isSablier) || matchesPattern || (config.skipBuildx && isBuildx),
                groupName: labels["kuvafleet.group"] || labels["com.docker.compose.project"] || config.defaultGroup,
                customName: labels["kuvafleet.name"],
                interval: Number.isFinite(parsedInterval) && parsedInterval >= MIN_LABEL_INTERVAL_SEC ? parsedInterval : undefined,
              });
            }

            resolve(containers);
          } catch (err) {
            reject(err);
          }
        });
      });

      req.on("timeout", () => req.destroy(new Error("Docker socket request timed out after 10s")));
      req.on("error", reject);
      req.end();
    });
  }
}
