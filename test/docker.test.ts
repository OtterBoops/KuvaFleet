import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DockerClient, imageRepositoryName, isBuildxContainer } from "../src/docker.js";
import { FleetConfig } from "../src/types.js";

const baseConfig = (overrides: Partial<FleetConfig> = {}): FleetConfig => ({
  kuvaszUrl: "http://kuvasz:8080",
  kuvaszApiKey: "test-api-key",
  kuvaszDockerHost: "local",
  dockerSocket: "unused-in-tests",
  syncIntervalMs: 30_000,
  autoDeregister: true,
  defaultGroup: "Standalone",
  ignorePatterns: [],
  skipBuildx: true,
  skipSablier: true,
  metricsHistoryEnabled: false,
  restartAlertEnabled: true,
  ...overrides,
});

const makeTestSocketPath = (): string => {
  const id = `kuvafleet-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`);
};

const cleanupSocketPath = async (socketPath: string): Promise<void> => {
  if (process.platform !== "win32") {
    await fs.rm(socketPath, { force: true });
  }
};

const startDockerStub = async (
  body: unknown,
  statusCode = 200,
): Promise<{ client: DockerClient; requestUrls: string[]; close: () => Promise<void> }> => {
  const socketPath = makeTestSocketPath();
  const requestUrls: string[] = [];
  const server = http.createServer((req, res) => {
    requestUrls.push(req.url || "");
    res.writeHead(statusCode, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupSocketPath(socketPath);
  };
  return { client: new DockerClient(socketPath), requestUrls, close };
};

const startChunkedDockerStub = async (
  chunks: Buffer[],
): Promise<{ client: DockerClient; requestUrls: string[]; close: () => Promise<void> }> => {
  const socketPath = makeTestSocketPath();
  const requestUrls: string[] = [];
  const server = http.createServer(async (req, res) => {
    requestUrls.push(req.url || "");
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    for (const chunk of chunks) {
      res.write(chunk);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupSocketPath(socketPath);
  };
  return { client: new DockerClient(socketPath), requestUrls, close };
};

describe("imageRepositoryName", () => {
  it("strips registry, tag and digest", () => {
    assert.equal(imageRepositoryName("nginx:latest"), "nginx");
    assert.equal(imageRepositoryName("nginx"), "nginx");
    assert.equal(imageRepositoryName("ghcr.io/linuxserver/sonarr:4.0.0"), "sonarr");
    assert.equal(imageRepositoryName("ghcr.io/linuxserver/sonarr@sha256:abc123"), "sonarr");
    assert.equal(imageRepositoryName("linuxserver/sonarr:latest"), "sonarr");
  });
});

describe("isBuildxContainer", () => {
  it("detects buildx names", () => {
    assert.equal(isBuildxContainer("buildx_buildkit_mybuilder0", ""), true);
    assert.equal(isBuildxContainer("myapp", ""), false);
  });

  it("detects the buildkit repository", () => {
    assert.equal(isBuildxContainer("anything", "moby/buildkit:buildx-stable-1"), true);
    assert.equal(isBuildxContainer("anything", "nginx:latest"), false);
  });
});

describe("DockerClient.getContainers", () => {
  it("requests the container list over the socket and strips the leading slash", async (t) => {
    const stub = await startDockerStub([{ Id: "abc", Names: ["/api"], Image: "nginx:latest", Labels: {} }]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(stub.requestUrls, ["/containers/json?all=1"]);
    assert.equal(containers.length, 1);
    assert.equal(containers[0].name, "api");
  });

  it("decodes a multi-byte UTF-8 character split across response chunks", async (t) => {
    const name = "café-監視-🐳";
    const payload = Buffer.from(
      JSON.stringify([{ Id: "a", Names: [`/${name}`], Image: "nginx:latest", Labels: { "kuvafleet.name": name } }]),
      "utf8",
    );
    const marker = Buffer.from("🐳", "utf8");
    const splitAt = payload.indexOf(marker) + 2;
    assert.ok(splitAt > 2);
    const stub = await startChunkedDockerStub([payload.subarray(0, splitAt), payload.subarray(splitAt)]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.equal(containers.length, 1);
    assert.equal(containers[0].name, name);
    assert.equal(containers[0].customName, name);
  });

  it("skips entries without a usable name", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: [], Image: "nginx:latest", Labels: {} },
      { Id: "b", Names: ["/"], Image: "nginx:latest", Labels: {} },
      { Id: "missing-names", Image: "nginx:latest", Labels: {} },
      { Id: "c", Names: ["/keep"], Image: "nginx:latest" },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(
      containers.map((c) => c.name),
      ["keep"],
    );
  });

  it("marks containers ignored by the kuvafleet.ignore label", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/explicit"], Image: "nginx:latest", Labels: { "kuvafleet.ignore": "true" } },
      { Id: "b", Names: ["/normal"], Image: "nginx:latest", Labels: {} },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(
      containers.map((c) => c.ignored),
      [true, false],
    );
  });

  it("marks containers ignored when an IGNORE pattern matches", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/api-dev"], Image: "nginx:latest", Labels: {} },
      { Id: "b", Names: ["/dev-api"], Image: "nginx:latest", Labels: {} },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig({ ignorePatterns: [/^.*-dev$/i] }));

    assert.deepEqual(
      containers.map((c) => c.ignored),
      [true, false],
    );
  });

  it("ignores sablier containers only when skipSablier is set", async (t) => {
    const body = [{ Id: "a", Names: ["/sablier-app"], Image: "nginx:latest", Labels: { "sablier.enable": "true" } }];

    const skipping = await startDockerStub(body);
    t.after(skipping.close);
    const skipped = await skipping.client.getContainers(baseConfig({ skipSablier: true }));
    assert.equal(skipped[0].ignored, true);

    const keeping = await startDockerStub(body);
    t.after(keeping.close);
    const kept = await keeping.client.getContainers(baseConfig({ skipSablier: false }));
    assert.equal(kept[0].ignored, false);
  });

  it("lets an explicit include override the sablier skip", async (t) => {
    const stub = await startDockerStub([
      {
        Id: "a",
        Names: ["/sablier-keep"],
        Image: "nginx:latest",
        Labels: { "sablier.enable": "true", "kuvafleet.ignore": "false" },
      },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig({ skipSablier: true }));

    assert.equal(containers[0].ignored, false);
  });

  it("ignores buildx containers only when skipBuildx is set", async (t) => {
    const body = [{ Id: "a", Names: ["/buildx_buildkit_builder0"], Image: "moby/buildkit:buildx-stable-1", Labels: {} }];

    const skipping = await startDockerStub(body);
    t.after(skipping.close);
    const skipped = await skipping.client.getContainers(baseConfig({ skipBuildx: true }));
    assert.equal(skipped[0].ignored, true);

    const keeping = await startDockerStub(body);
    t.after(keeping.close);
    const kept = await keeping.client.getContainers(baseConfig({ skipBuildx: false }));
    assert.equal(kept[0].ignored, false);
  });

  it("resolves groupName through the label priority chain", async (t) => {
    const stub = await startDockerStub([
      {
        Id: "a",
        Names: ["/a"],
        Image: "nginx:latest",
        Labels: { "kuvafleet.group": "Fleet", "com.docker.compose.project": "compose" },
      },
      { Id: "b", Names: ["/b"], Image: "nginx:latest", Labels: { "com.docker.compose.project": "compose" } },
      { Id: "c", Names: ["/c"], Image: "nginx:latest", Labels: {} },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig({ defaultGroup: "Standalone" }));

    assert.deepEqual(
      containers.map((c) => c.groupName),
      ["Fleet", "compose", "Standalone"],
    );
  });

  it("reads customName from kuvafleet.name", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/a"], Image: "nginx:latest", Labels: { "kuvafleet.name": "Fleet Name" } },
      { Id: "b", Names: ["/b"], Image: "nginx:latest", Labels: {} },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(
      containers.map((c) => c.customName),
      ["Fleet Name", undefined],
    );
  });

  it("trims labels and parses boolean labels case-insensitively", async (t) => {
    const stub = await startDockerStub([
      {
        Id: "a",
        Names: ["/a"],
        Image: "nginx:latest",
        Labels: {
          "kuvafleet.ignore": "  TRUE ",
          "kuvafleet.group": "  Backend  ",
          "kuvafleet.name": "  API Server  ",
        },
      },
      {
        Id: "b",
        Names: ["/b"],
        Image: "nginx:latest",
        Labels: {
          "sablier.enable": " True ",
          "kuvafleet.ignore": " False ",
          "kuvafleet.group": "   ",
          "com.docker.compose.project": "  media  ",
          "kuvafleet.name": "   ",
        },
      },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig({ skipSablier: true }));

    assert.deepEqual(
      containers.map((c) => ({ ignored: c.ignored, groupName: c.groupName, customName: c.customName })),
      [
        { ignored: true, groupName: "Backend", customName: "API Server" },
        { ignored: false, groupName: "media", customName: undefined },
      ],
    );
  });

  it("accepts intervals of 5 seconds or more, caps at 2147483, and drops smaller or invalid values", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/a"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "5" } },
      { Id: "b", Names: ["/b"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "60" } },
      { Id: "c", Names: ["/c"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "2147483" } },
      { Id: "d", Names: ["/d"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "3000000" } },
      { Id: "e", Names: ["/e"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "4" } },
      { Id: "f", Names: ["/f"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "abc" } },
      { Id: "g", Names: ["/g"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "2m" } },
      { Id: "h", Names: ["/h"], Image: "nginx:latest", Labels: {} },
      { Id: "i", Names: ["/i"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "9".repeat(400) } },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(
      containers.map((c) => c.interval),
      [5, 60, 2147483, 2147483, undefined, undefined, undefined, undefined, undefined],
    );
  });

  it("rejects on malformed or non-array JSON responses", async (t) => {
    const malformed = await startDockerStub("{not-json");
    t.after(malformed.close);
    await assert.rejects(() => malformed.client.getContainers(baseConfig()), SyntaxError);

    const nonArray = await startDockerStub({ message: "unexpected object" });
    t.after(nonArray.close);
    await assert.rejects(() => nonArray.client.getContainers(baseConfig()), /non-array containers response/);
  });

  it("rejects when the daemon returns an error status", async (t) => {
    const stub = await startDockerStub("nope", 500);
    t.after(stub.close);

    await assert.rejects(() => stub.client.getContainers(baseConfig()), /Docker API HTTP 500/);
  });
});
