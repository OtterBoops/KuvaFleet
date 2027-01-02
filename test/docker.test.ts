import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DockerClient,
  DockerContainerEvent,
  imageRepositoryName,
  isBuildxContainer,
  isCleanExitedContainer,
  parseDockerTarget,
} from "../src/docker.js";
import { FleetConfig } from "../src/types.js";

const baseConfig = (overrides: Partial<FleetConfig> = {}): FleetConfig => ({
  kuvaszUrl: "http://kuvasz:8080",
  kuvaszApiKey: "test-api-key",
  kuvaszDockerHost: "local",
  dockerSocket: "unused-in-tests",
  syncIntervalMs: 30_000,
  autoDeregister: true,
  defaultGroup: "Standalone",
  defaultInterval: 60,
  ignorePatterns: [],
  ignoreGroupPatterns: [],
  skipBuildx: true,
  skipSablier: true,
  skipExitedClean: true,
  metricsHistoryEnabled: false,
  restartAlertEnabled: true,
  eventsEnabled: true,
  eventDebounceMs: 2000,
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

describe("parseDockerTarget", () => {
  it("parses plain socket paths and Windows named pipes", () => {
    assert.deepEqual(parseDockerTarget("/var/run/docker.sock"), { socketPath: "/var/run/docker.sock" });
    assert.deepEqual(parseDockerTarget("  /custom/docker.sock  "), { socketPath: "/custom/docker.sock" });
    assert.deepEqual(parseDockerTarget("\\\\.\\pipe\\docker_engine"), { socketPath: "\\\\.\\pipe\\docker_engine" });
  });

  it("parses unix:// URLs into socketPath", () => {
    assert.deepEqual(parseDockerTarget("unix:///var/run/docker.sock"), { socketPath: "/var/run/docker.sock" });
    assert.deepEqual(parseDockerTarget("unix:///tmp/my%20docker.sock"), { socketPath: "/tmp/my docker.sock" });
  });

  it("parses tcp:// and http:// URLs into hostname and port", () => {
    assert.deepEqual(parseDockerTarget("tcp://docker-socket-proxy:2375"), { hostname: "docker-socket-proxy", port: 2375 });
    assert.deepEqual(parseDockerTarget("tcp://docker-socket-proxy"), { hostname: "docker-socket-proxy", port: 2375 });
    assert.deepEqual(parseDockerTarget("tcp://[::1]:2375"), { hostname: "::1", port: 2375 });
    assert.deepEqual(parseDockerTarget("http://127.0.0.1:2375/"), { hostname: "127.0.0.1", port: 2375 });
    assert.deepEqual(parseDockerTarget("http://docker-socket-proxy"), { hostname: "docker-socket-proxy", port: 80 });
    assert.deepEqual(parseDockerTarget("http://localhost:80"), { hostname: "localhost", port: 80 });
  });

  it("rejects empty, malformed, or unsupported endpoints", () => {
    assert.throws(() => parseDockerTarget("   "), /must not be empty/);
    assert.throws(() => parseDockerTarget("https://docker-socket-proxy:2376"), /Unsupported Docker endpoint scheme/);
    assert.throws(() => parseDockerTarget("ssh://user@host"), /Unsupported Docker endpoint scheme/);
    assert.throws(() => parseDockerTarget("unix://var/run/docker.sock"), /expected unix:\/\/\/path\/to\/docker\.sock/);
    assert.throws(() => parseDockerTarget("unix:///"), /missing socket path/);
    assert.throws(() => parseDockerTarget("unix:///var/run/docker%ZZ.sock"), /invalid percent-encoding/);
    assert.throws(() => parseDockerTarget("tcp://"), /missing hostname/);
    assert.throws(() => parseDockerTarget("http://:2375"), /Invalid Docker endpoint URL/);
    assert.throws(() => parseDockerTarget("http://user:pass@docker-socket-proxy:2375"), /credentials in URL are not supported/);
    assert.throws(() => parseDockerTarget("http://docker-socket-proxy:2375/api"), /URL paths are not supported/);
    assert.throws(() => parseDockerTarget("tcp://docker-socket-proxy:2375?foo=1"), /query strings and fragments are not supported/);
    assert.throws(() => parseDockerTarget("http://docker-socket-proxy:2375#frag"), /query strings and fragments are not supported/);
    assert.throws(() => parseDockerTarget("http://docker-socket-proxy:0"), /invalid port/);
  });
});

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

describe("isCleanExitedContainer", () => {
  it("matches exited containers with exit code 0", () => {
    assert.equal(isCleanExitedContainer("exited", "Exited (0) 2 hours ago"), true);
    assert.equal(isCleanExitedContainer("EXITED", "exited (0) Less than a second ago"), true);
    assert.equal(isCleanExitedContainer("exited", "Exited (0)"), true);
  });

  it("rejects non-zero exits, other states, and missing fields", () => {
    assert.equal(isCleanExitedContainer("exited", "Exited (1) 5 minutes ago"), false);
    assert.equal(isCleanExitedContainer("exited", "Exited (137) 10 seconds ago"), false);
    assert.equal(isCleanExitedContainer("exited", "Exited (01) 5 minutes ago"), false);
    assert.equal(isCleanExitedContainer("running", "Up 2 hours"), false);
    assert.equal(isCleanExitedContainer("running", "Exited (0) 2 hours ago"), false);
    assert.equal(isCleanExitedContainer("exited", undefined), false);
    assert.equal(isCleanExitedContainer(undefined, "Exited (0) 2 hours ago"), false);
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

  it("skips non-object items and entries without a usable name", async (t) => {
    const stub = await startDockerStub([
      null,
      "string-entry",
      42,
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

  it("marks containers ignored by the kuvafleet.ignore label using boolean flag values", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/explicit-true"], Image: "nginx:latest", Labels: { "kuvafleet.ignore": "true" } },
      { Id: "b", Names: ["/explicit-one"], Image: "nginx:latest", Labels: { "kuvafleet.ignore": "1" } },
      { Id: "c", Names: ["/explicit-yes"], Image: "nginx:latest", Labels: { "kuvafleet.ignore": "YES" } },
      { Id: "d", Names: ["/explicit-on"], Image: "nginx:latest", Labels: { "kuvafleet.ignore": "on" } },
      { Id: "e", Names: ["/normal"], Image: "nginx:latest", Labels: {} },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(
      containers.map((c) => c.ignored),
      [true, true, true, true, false],
    );
  });

  it("lets kuvafleet.ignore falsy flag values override IGNORE_CONTAINERS and SKIP_BUILDX", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/api-dev"], Image: "nginx:latest", Labels: { "kuvafleet.ignore": "false" } },
      { Id: "b", Names: ["/web-dev"], Image: "nginx:latest", Labels: { "kuvafleet.ignore": "0" } },
      { Id: "c", Names: ["/buildx_buildkit_builder0"], Image: "moby/buildkit:buildx-stable-1", Labels: { "kuvafleet.ignore": "no" } },
      { Id: "d", Names: ["/buildx_buildkit_builder1"], Image: "moby/buildkit:buildx-stable-1", Labels: { "kuvafleet.ignore": "off" } },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig({ ignorePatterns: [/^.*-dev$/i], skipBuildx: true }));

    assert.deepEqual(
      containers.map((c) => c.ignored),
      [false, false, false, false],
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

  it("marks clean-exited containers skipIfUnmonitored when skipExitedClean is enabled unless opted in", async (t) => {
    const body = [
      { Id: "a", Names: ["/db-migrate"], Image: "app:latest", State: "exited", Status: "Exited (0) 5 minutes ago", Labels: {} },
      { Id: "b", Names: ["/crashed"], Image: "app:latest", State: "exited", Status: "Exited (1) 5 minutes ago", Labels: {} },
      { Id: "c", Names: ["/running"], Image: "app:latest", State: "running", Status: "Up 5 minutes", Labels: {} },
      {
        Id: "d",
        Names: ["/opted-in"],
        Image: "app:latest",
        State: "exited",
        Status: "Exited (0) 1 minute ago",
        Labels: { "kuvafleet.ignore": "false" },
      },
    ];

    const skipping = await startDockerStub(body);
    t.after(skipping.close);
    const skipped = await skipping.client.getContainers(baseConfig({ skipExitedClean: true }));
    assert.deepEqual(
      skipped.map((c) => ({ name: c.name, ignored: c.ignored, skipIfUnmonitored: c.skipIfUnmonitored })),
      [
        { name: "db-migrate", ignored: false, skipIfUnmonitored: true },
        { name: "crashed", ignored: false, skipIfUnmonitored: false },
        { name: "running", ignored: false, skipIfUnmonitored: false },
        { name: "opted-in", ignored: false, skipIfUnmonitored: false },
      ],
    );

    const keeping = await startDockerStub(body);
    t.after(keeping.close);
    const kept = await keeping.client.getContainers(baseConfig({ skipExitedClean: false }));
    assert.deepEqual(
      kept.map((c) => c.skipIfUnmonitored),
      [false, false, false, false],
    );
  });

  it("marks containers ignored when IGNORE_GROUPS matches groupName or compose project unless opted in", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/dev-api"], Image: "nginx:latest", Labels: { "com.docker.compose.project": "dev-stack" } },
      {
        Id: "b",
        Names: ["/dev-custom-group"],
        Image: "nginx:latest",
        Labels: { "com.docker.compose.project": "dev-stack", "kuvafleet.group": "Backend" },
      },
      { Id: "c", Names: ["/labeled-group"], Image: "nginx:latest", Labels: { "kuvafleet.group": "Staging" } },
      { Id: "d", Names: ["/prod-api"], Image: "nginx:latest", Labels: { "com.docker.compose.project": "prod" } },
      {
        Id: "e",
        Names: ["/dev-opted-in"],
        Image: "nginx:latest",
        Labels: { "com.docker.compose.project": "dev-stack", "kuvafleet.ignore": "false" },
      },
      { Id: "f", Names: ["/standalone"], Image: "nginx:latest", Labels: {} },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(
      baseConfig({ ignoreGroupPatterns: [/^dev-.*$/i, /^staging$/i], defaultGroup: "Standalone" }),
    );

    assert.deepEqual(
      containers.map((c) => ({ name: c.name, ignored: c.ignored })),
      [
        { name: "dev-api", ignored: true },
        { name: "dev-custom-group", ignored: true },
        { name: "labeled-group", ignored: true },
        { name: "prod-api", ignored: false },
        { name: "dev-opted-in", ignored: false },
        { name: "standalone", ignored: false },
      ],
    );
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

  it("clamps positive intervals 1-4 to 5, caps at 2147483, and drops 0 or invalid values", async (t) => {
    const stub = await startDockerStub([
      { Id: "a", Names: ["/a"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "5" } },
      { Id: "b", Names: ["/b"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "60" } },
      { Id: "c", Names: ["/c"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "2147483" } },
      { Id: "d", Names: ["/d"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "3000000" } },
      { Id: "e", Names: ["/e"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "4" } },
      { Id: "e2", Names: ["/e2"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "1" } },
      { Id: "e3", Names: ["/e3"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "0" } },
      { Id: "f", Names: ["/f"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "abc" } },
      { Id: "g", Names: ["/g"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "2m" } },
      { Id: "h", Names: ["/h"], Image: "nginx:latest", Labels: {} },
      { Id: "i", Names: ["/i"], Image: "nginx:latest", Labels: { "kuvafleet.interval": "9".repeat(400) } },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(
      containers.map((c) => c.interval),
      [5, 60, 2147483, 2147483, 5, 5, undefined, undefined, undefined, undefined, undefined],
    );
  });

  it("parses integrations, failure-threshold, timeout-ms, metrics, and restart-alert labels", async (t) => {
    const stub = await startDockerStub([
      {
        Id: "a",
        Names: ["/configured"],
        Image: "nginx:latest",
        Labels: {
          "kuvafleet.integrations": " slack:ops , discord:alerts , slack:ops ",
          "kuvafleet.failure-threshold": "3",
          "kuvafleet.timeout-ms": "5000",
          "kuvafleet.metrics": "yes",
          "kuvafleet.restart-alert": "off",
        },
      },
      {
        Id: "b",
        Names: ["/cleared-integrations"],
        Image: "nginx:latest",
        Labels: {
          "kuvafleet.integrations": "   ",
          "kuvafleet.metrics": "false",
          "kuvafleet.restart-alert": "1",
        },
      },
      {
        Id: "c",
        Names: ["/invalid-and-absent"],
        Image: "nginx:latest",
        Labels: {
          "kuvafleet.failure-threshold": "0",
          "kuvafleet.timeout-ms": "5s",
          "kuvafleet.metrics": "maybe",
          "kuvafleet.restart-alert": "",
        },
      },
      {
        Id: "d",
        Names: ["/clamped"],
        Image: "nginx:latest",
        Labels: {
          "kuvafleet.failure-threshold": "999999999999",
          "kuvafleet.timeout-ms": "999999999999",
        },
      },
    ]);
    t.after(stub.close);

    const containers = await stub.client.getContainers(baseConfig());

    assert.deepEqual(
      containers.map((c) => ({
        name: c.name,
        integrations: c.integrations,
        failureCountThreshold: c.failureCountThreshold,
        timeoutMs: c.timeoutMs,
        metricsHistoryEnabled: c.metricsHistoryEnabled,
        restartAlertEnabled: c.restartAlertEnabled,
      })),
      [
        {
          name: "configured",
          integrations: ["slack:ops", "discord:alerts"],
          failureCountThreshold: 3,
          timeoutMs: 5000,
          metricsHistoryEnabled: true,
          restartAlertEnabled: false,
        },
        {
          name: "cleared-integrations",
          integrations: [],
          failureCountThreshold: undefined,
          timeoutMs: undefined,
          metricsHistoryEnabled: false,
          restartAlertEnabled: true,
        },
        {
          name: "invalid-and-absent",
          integrations: undefined,
          failureCountThreshold: undefined,
          timeoutMs: undefined,
          metricsHistoryEnabled: undefined,
          restartAlertEnabled: undefined,
        },
        {
          name: "clamped",
          integrations: undefined,
          failureCountThreshold: 2_147_483_647,
          timeoutMs: 2_147_483_647,
          metricsHistoryEnabled: undefined,
          restartAlertEnabled: undefined,
        },
      ],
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

  it("rejects when the response closes before the body finishes", async (t) => {
    const socketPath = makeTestSocketPath();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write('[{"Id":"a"');
      res.destroy();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await assert.rejects(() => new DockerClient(socketPath).getContainers(baseConfig()), /aborted|closed|ECONNRESET|socket hang up/i);
  });

  it("rejects when the Docker endpoint is unreachable", async () => {
    const missingSocket = makeTestSocketPath();
    await assert.rejects(() => new DockerClient(missingSocket).getContainers(baseConfig()), /ENOENT|ECONNREFUSED/);
  });

  it("rejects when the Docker API request times out", async (t) => {
    const socketPath = makeTestSocketPath();
    const server = http.createServer((_req, _res) => {
      // Intentionally stall without responding
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    const client = new DockerClient(socketPath, { requestTimeoutMs: 50 });
    await assert.rejects(() => client.getContainers(baseConfig()), /timed out after 50ms/);
  });

  it("requests containers over tcp:// and http:// endpoints", async (t) => {
    const requestUrls: string[] = [];
    const server = http.createServer((req, res) => {
      requestUrls.push(req.url || "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ Id: "t1", Names: ["/proxied-app"], Image: "nginx:latest", Labels: {} }]));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const address = server.address();
    assert.ok(address && typeof address === "object");

    const tcpContainers = await new DockerClient(`tcp://127.0.0.1:${address.port}`).getContainers(baseConfig());
    const httpContainers = await new DockerClient(`http://127.0.0.1:${address.port}`).getContainers(baseConfig());

    assert.deepEqual(requestUrls, ["/containers/json?all=1", "/containers/json?all=1"]);
    assert.equal(tcpContainers[0].name, "proxied-app");
    assert.equal(httpContainers[0].name, "proxied-app");
  });

  if (process.platform !== "win32") {
    it("requests containers over a unix:// URL", async (t) => {
      const socketPath = makeTestSocketPath();
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ Id: "u1", Names: ["/unix-url-app"], Image: "nginx:latest", Labels: {} }]));
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await cleanupSocketPath(socketPath);
      });

      const containers = await new DockerClient(`unix://${socketPath}`).getContainers(baseConfig());
      assert.equal(containers.length, 1);
      assert.equal(containers[0].name, "unix-url-app");
    });
  }
});

describe("DockerClient.watchContainerEvents", () => {
  const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it("parses NDJSON events split across chunks with multi-byte UTF-8 and skips malformed lines", async (t) => {
    const socketPath = makeTestSocketPath();
    const requestUrls: string[] = [];
    const received: DockerContainerEvent[] = [];

    const name = "café-監視-🐳";
    const ev1 = JSON.stringify({
      status: "start",
      id: "abc123",
      time: 1700000001,
      Actor: { ID: "abc123", Attributes: { name: `/${name}` } },
    });
    const ev2 = JSON.stringify({
      Action: "destroy",
      Actor: { ID: "def456", Attributes: { name: "temp-app" } },
      time: 1700000002,
    });
    const streamPayload = Buffer.from(`${ev1}\n{bad-json\n\n${ev2}\n`, "utf8");
    const marker = Buffer.from("🐳", "utf8");
    const splitAt = streamPayload.indexOf(marker) + 2;
    assert.ok(splitAt > 2);

    const server = http.createServer((req, res) => {
      requestUrls.push(req.url || "");
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.write(streamPayload.subarray(0, splitAt));
      setTimeout(() => {
        if (!res.destroyed) res.write(streamPayload.subarray(splitAt));
      }, 15);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = new DockerClient(socketPath);
    const watcher = client.watchContainerEvents((ev) => received.push(ev), {
      initialDelayMs: 20,
      maxDelayMs: 100,
      stableResetMs: 500,
    });
    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => received.length === 2);

    const expectedFilter = encodeURIComponent(JSON.stringify({ type: ["container"], event: ["start", "die", "destroy"] }));
    assert.equal(requestUrls[0], `/events?filters=${expectedFilter}`);
    assert.deepEqual(received, [
      { status: "start", id: "abc123", name, time: 1700000001 },
      { status: "destroy", id: "def456", name: "temp-app", time: 1700000002 },
    ]);
  });

  it("processes the final event once before reconnecting even without a trailing newline and trims before stripping leading slash", async (t) => {
    const socketPath = makeTestSocketPath();
    const received: DockerContainerEvent[] = [];
    const warnings: string[] = [];
    t.mock.method(console, "warn", (message: string) => warnings.push(message));
    let connections = 0;
    const server = http.createServer((_req, res) => {
      connections++;
      res.writeHead(200, { "content-type": "application/json" });
      if (connections === 1) {
        res.write('{"status":"start","id":"first"}\n  {"Action":"die",');
        res.end('"Actor":{"ID":"last","Attributes":{"name":" /worker "}}}  ');
      } else if (connections === 2) {
        res.end("{bad-json");
      } else if (connections === 3) {
        res.end('{"status":"destroy","id":"next"}\n  ');
      } else {
        res.flushHeaders();
      }
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const watcher = new DockerClient(socketPath).watchContainerEvents((event) => received.push(event), {
      initialDelayMs: 10,
      maxDelayMs: 20,
    });
    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => connections === 4);
    assert.deepEqual(received, [
      { status: "start", id: "first", name: undefined, time: undefined },
      { status: "die", id: "last", name: "worker", time: undefined },
      { status: "destroy", id: "next", name: undefined, time: undefined },
    ]);
    assert.equal(warnings.filter((message) => message.includes("Skipping malformed Docker event line")).length, 1);
  });

  it("reconnects with exponential backoff on HTTP 500 and immediate disconnect", async (t) => {
    const socketPath = makeTestSocketPath();
    const connectTimes: number[] = [];
    const received: DockerContainerEvent[] = [];

    const server = http.createServer((_req, res) => {
      connectTimes.push(Date.now());
      const attempt = connectTimes.length;
      if (attempt === 1) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
        return;
      }
      if (attempt === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.write(`${JSON.stringify({ status: "die", id: "c3", Actor: { Attributes: { name: "worker" } } })}\n`);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = new DockerClient(socketPath);
    const watcher = client.watchContainerEvents((ev) => received.push(ev), {
      initialDelayMs: 30,
      maxDelayMs: 200,
      stableResetMs: 500,
    });
    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => received.length === 1);

    assert.equal(connectTimes.length, 3);
    assert.ok(connectTimes[1] - connectTimes[0] >= 20, `expected first backoff >= 20ms, got ${connectTimes[1] - connectTimes[0]}`);
    assert.ok(connectTimes[2] - connectTimes[1] >= 45, `expected second backoff >= 45ms, got ${connectTimes[2] - connectTimes[1]}`);
    assert.deepEqual(received[0], { status: "die", id: "c3", name: "worker", time: undefined });
  });

  it("stops cleanly without scheduling further reconnects", async (t) => {
    const socketPath = makeTestSocketPath();
    let connections = 0;

    const server = http.createServer((_req, res) => {
      connections++;
      res.writeHead(200, { "content-type": "application/json" });
      res.flushHeaders();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = new DockerClient(socketPath);
    const watcher = client.watchContainerEvents(() => {}, {
      initialDelayMs: 20,
      maxDelayMs: 100,
      stableResetMs: 500,
    });
    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => connections === 1);
    watcher.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(connections, 1);
  });

  it("streams container events over tcp:// and http:// endpoints", async (t) => {
    const received: DockerContainerEvent[] = [];
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(`${JSON.stringify({ status: "start", id: "tcp1", Actor: { Attributes: { name: "/proxy-ev" } } })}\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = server.address();
    assert.ok(address && typeof address === "object");

    const tcpWatcher = new DockerClient(`tcp://127.0.0.1:${address.port}`).watchContainerEvents((ev) => received.push(ev), {
      initialDelayMs: 20,
      maxDelayMs: 100,
      stableResetMs: 500,
    });
    const httpWatcher = new DockerClient(`http://127.0.0.1:${address.port}`).watchContainerEvents((ev) => received.push(ev), {
      initialDelayMs: 20,
      maxDelayMs: 100,
      stableResetMs: 500,
    });

    t.after(async () => {
      tcpWatcher.stop();
      httpWatcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    await waitFor(() => received.length === 2);

    assert.deepEqual(received, [
      { status: "start", id: "tcp1", name: "proxy-ev", time: undefined },
      { status: "start", id: "tcp1", name: "proxy-ev", time: undefined },
    ]);
  });

  it("invokes onReconnect only on reconnects after a drop, skips invalid event shapes, and stops mid-chunk", async (t) => {
    const socketPath = makeTestSocketPath();
    const received: DockerContainerEvent[] = [];
    const warnings: string[] = [];
    t.mock.method(console, "warn", (message: string) => warnings.push(message));
    let connections = 0;
    let reconnects = 0;

    const server = http.createServer((_req, res) => {
      connections++;
      res.writeHead(200, { "content-type": "application/json" });
      if (connections === 1) {
        res.end('"not-an-object"\n{"status":"start"}\n{"id":"only-id"}\n{"status":"start","id":"c1"}\n');
      } else {
        res.write('{"status":"die","id":"c2"}\n{"status":"destroy","id":"c3"}\n');
      }
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const watcher = new DockerClient(socketPath).watchContainerEvents(
      (ev) => {
        received.push(ev);
        if (ev.id === "c2") watcher.stop();
      },
      {
        initialDelayMs: 15,
        maxDelayMs: 50,
        stableResetMs: 500,
        onReconnect: () => {
          reconnects++;
        },
      },
    );
    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => received.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(reconnects, 1);
    assert.deepEqual(
      received.map((e) => e.id),
      ["c1", "c2"],
    );
    assert.ok(warnings.some((w) => w.includes("non-object Docker event line")));
    assert.ok(warnings.some((w) => w.includes("missing status or id")));
  });

  it("resets reconnect backoff after staying connected past stableResetMs", async (t) => {
    const socketPath = makeTestSocketPath();
    const connectTimes: number[] = [];

    const server = http.createServer((_req, res) => {
      connectTimes.push(Date.now());
      const attempt = connectTimes.length;
      if (attempt === 1) {
        res.writeHead(500);
        res.end("boom");
        return;
      }
      if (attempt === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.flushHeaders();
        setTimeout(() => {
          if (!res.destroyed) res.end();
        }, 60);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.flushHeaders();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const watcher = new DockerClient(socketPath).watchContainerEvents(() => {}, {
      initialDelayMs: 25,
      maxDelayMs: 400,
      stableResetMs: 30,
    });
    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => connectTimes.length === 3);
    // Attempt 1 failed -> delay became 50ms. Attempt 2 stayed open 60ms (> 30ms stableResetMs) -> reset back to 25ms.
    const delayAfterStable = connectTimes[2] - (connectTimes[1] + 60);
    assert.ok(delayAfterStable < 45, `expected reset backoff (~25ms), got ~${delayAfterStable}ms`);
  });

  it("retries on connection errors and recovers once the endpoint starts listening", async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, "warn", (message: string) => warnings.push(message));

    const socketPath = makeTestSocketPath();
    const received: DockerContainerEvent[] = [];
    let server: http.Server | null = null;

    const watcher = new DockerClient(socketPath).watchContainerEvents((ev) => received.push(ev), {
      initialDelayMs: 25,
      maxDelayMs: 100,
      stableResetMs: 500,
    });

    t.after(async () => {
      watcher.stop();
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => warnings.some((w) => w.includes("Docker events request error")));

    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(`${JSON.stringify({ status: "start", id: "recovered1", Actor: { Attributes: { name: "web" } } })}\n`);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    await waitFor(() => received.length === 1);
    assert.deepEqual(received[0], { status: "start", id: "recovered1", name: "web", time: undefined });
  });

  it("reconnects after an abrupt mid-stream socket drop and skips null/blank-name/bad-time fields", async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, "warn", (message: string) => warnings.push(message));

    const socketPath = makeTestSocketPath();
    const received: DockerContainerEvent[] = [];
    let connections = 0;
    let reconnects = 0;

    const server = http.createServer((_req, res) => {
      connections++;
      res.writeHead(200, { "content-type": "application/json" });
      if (connections === 1) {
        res.write('null\n123\n{"status":"start","id":"e1","time":"not-a-number","Actor":{"Attributes":{"name":"   "}}}\n');
        setTimeout(() => res.destroy(), 10);
      } else {
        res.write('{"status":"die","id":"e2"}\n');
      }
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const watcher = new DockerClient(socketPath).watchContainerEvents((ev) => received.push(ev), {
      initialDelayMs: 15,
      maxDelayMs: 50,
      stableResetMs: 500,
      onReconnect: () => {
        reconnects++;
      },
    });

    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => received.length === 2);
    assert.equal(reconnects, 1);
    assert.deepEqual(received, [
      { status: "start", id: "e1", name: undefined, time: undefined },
      { status: "die", id: "e2", name: undefined, time: undefined },
    ]);
    assert.ok(warnings.some((w) => w.includes("non-object Docker event line")));
  });

  it("cancels pending reconnect timers on stop and handles repeated stop calls cleanly", async (t) => {
    t.mock.method(console, "warn", () => {});
    const socketPath = makeTestSocketPath();
    let connections = 0;

    const server = http.createServer((_req, res) => {
      connections++;
      res.writeHead(500);
      res.end("err");
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const watcher = new DockerClient(socketPath).watchContainerEvents(() => {}, {
      initialDelayMs: 80,
      maxDelayMs: 200,
      stableResetMs: 500,
    });

    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => connections === 1);
    watcher.stop();
    watcher.stop();

    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal(connections, 1);
  });

  it("destroys a late response without emitting events if stopped before headers arrive", async (t) => {
    const socketPath = makeTestSocketPath();
    const received: DockerContainerEvent[] = [];
    let sendHeaders!: () => void;
    let sawRequest = false;

    const server = http.createServer((_req, res) => {
      sawRequest = true;
      sendHeaders = () => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"status":"start","id":"late1"}\n');
        }
      };
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const watcher = new DockerClient(socketPath).watchContainerEvents((ev) => received.push(ev), {
      initialDelayMs: 20,
      maxDelayMs: 100,
    });

    t.after(async () => {
      watcher.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanupSocketPath(socketPath);
    });

    await waitFor(() => sawRequest);
    watcher.stop();
    sendHeaders();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(received, []);
  });
});
