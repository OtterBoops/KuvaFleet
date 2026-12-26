import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { buildMonitorPayload, KuvaszApiError, KuvaszClient } from "../src/kuvasz.js";
import { FleetConfig } from "../src/types.js";

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const startStub = async (handler: (req: RecordedRequest, res: http.ServerResponse) => void) => {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const recorded: RecordedRequest = { method: req.method || "", url: req.url || "", headers: req.headers, body };
      requests.push(recorded);
      res.setHeader("connection", "close");
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { url: `http://127.0.0.1:${port}`, requests, close };
};

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const baseConfig = (url: string, overrides: Partial<FleetConfig> = {}): FleetConfig => ({
  kuvaszUrl: url,
  kuvaszApiKey: "test-api-key",
  kuvaszDockerHost: "local",
  dockerSocket: "unused-in-tests",
  syncIntervalMs: 30_000,
  autoDeregister: true,
  defaultGroup: "Standalone",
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

const payloadInput = {
  container: "app",
  dockerHost: "local",
  category: "my-project",
  metricsHistoryEnabled: false,
  restartAlertEnabled: true,
};

describe("buildMonitorPayload", () => {
  it("marks the monitor as KuvaFleet's own through metaValues", () => {
    assert.deepEqual(buildMonitorPayload(payloadInput).metaValues, { managedBy: "kuvafleet" });
  });

  it("uses the container name unless a display name overrides it", () => {
    assert.equal(buildMonitorPayload(payloadInput).name, "app");
    const named = buildMonitorPayload({ ...payloadInput, displayName: "Production API" });
    assert.equal(named.name, "Production API");
    assert.equal(named.container, "app");
  });

  it("maps host, category, flags and enabled state", () => {
    const payload = buildMonitorPayload({
      ...payloadInput,
      dockerHost: "homelab",
      category: "Backend Services",
      metricsHistoryEnabled: true,
      restartAlertEnabled: false,
    });

    assert.equal(payload.dockerHost, "homelab");
    assert.equal(payload.category, "Backend Services");
    assert.equal(payload.metricsHistoryEnabled, true);
    assert.equal(payload.restartAlertEnabled, false);
    assert.equal(payload.enabled, true);
  });

  it("defaults the check interval to 60 seconds and clamps to the 5 second floor", () => {
    assert.equal(buildMonitorPayload(payloadInput).uptimeCheckInterval, 60);
    assert.equal(buildMonitorPayload({ ...payloadInput, interval: 120 }).uptimeCheckInterval, 120);
    assert.equal(buildMonitorPayload({ ...payloadInput, interval: 5 }).uptimeCheckInterval, 5);
    assert.equal(buildMonitorPayload({ ...payloadInput, interval: 1 }).uptimeCheckInterval, 5);
  });
});

describe("KuvaszClient.verifyDockerHost", () => {
  it("resolves when the configured host exists and sends the API key header", async (t) => {
    const stub = await startStub((_req, res) => json(res, 200, [{ name: "local", url: "unix:///var/run/docker.sock" }]));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    await client.verifyDockerHost();

    assert.equal(stub.requests.length, 1);
    assert.equal(stub.requests[0].method, "GET");
    assert.equal(stub.requests[0].url, "/api/v2/docker-hosts");
    assert.equal(stub.requests[0].headers["x-api-key"], "test-api-key");
  });

  it("rejects with the configured host names when KUVASZ_DOCKER_HOST is missing", async (t) => {
    const stub = await startStub((_req, res) => json(res, 200, [{ name: "homelab" }]));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url, { kuvaszDockerHost: "local" }));
    await assert.rejects(() => client.verifyDockerHost(), /'local' is not configured.*homelab/);
  });

  it("strips trailing slashes from the base URL", async (t) => {
    const stub = await startStub((_req, res) => json(res, 200, [{ name: "local" }]));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(`${stub.url}/`));
    await client.verifyDockerHost();

    assert.equal(stub.requests[0].url, "/api/v2/docker-hosts");
  });

  it("rejects with a clear error when docker-hosts returns a non-array payload", async (t) => {
    const stub = await startStub((_req, res) => json(res, 200, { hosts: [] }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    await assert.rejects(() => client.verifyDockerHost(), /non-array docker-hosts response/);
  });

  it("rejects with a descriptive error when a 200 response is non-JSON HTML", async (t) => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>Login required</body></html>");
    });
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    await assert.rejects(() => client.verifyDockerHost(), /non-JSON response \(HTTP 200\): <html>/);
  });
});

describe("KuvaszClient.getMonitors", () => {
  it("lists docker monitors", async (t) => {
    const monitors = [{ id: 1, name: "app", dockerHost: "local", container: "app", metaValues: { managedBy: "kuvafleet" } }];
    const stub = await startStub((_req, res) => json(res, 200, monitors));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const result = await client.getMonitors();

    assert.deepEqual(result, monitors);
    assert.equal(stub.requests[0].url, "/api/v2/docker-monitors");
  });

  it("rejects when the API returns an error status", async (t) => {
    const stub = await startStub((_req, res) => json(res, 401, { message: "unauthorized" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    await assert.rejects(() => client.getMonitors(), /Kuvasz API HTTP 401/);
  });
});

describe("KuvaszClient.addMonitor", () => {
  it("posts the monitor payload and returns the created id", async (t) => {
    const stub = await startStub((_req, res) => json(res, 201, { id: 42, name: "app" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url, { metricsHistoryEnabled: true, restartAlertEnabled: false }));
    const id = await client.addMonitor({
      name: "app",
      ignored: false,
      groupName: "my-project",
      customName: "Production API",
      interval: 30,
    });

    assert.equal(id, 42);
    assert.equal(stub.requests.length, 1);
    const [req] = stub.requests;
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/v2/docker-monitors");
    assert.equal(req.headers["x-api-key"], "test-api-key");
    assert.equal(req.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(req.body), {
      name: "Production API",
      dockerHost: "local",
      container: "app",
      category: "my-project",
      uptimeCheckInterval: 30,
      enabled: true,
      metricsHistoryEnabled: true,
      restartAlertEnabled: false,
      metaValues: { managedBy: "kuvafleet" },
    });
  });

  it("returns null when the API rejects the monitor", async (t) => {
    const stub = await startStub((_req, res) => json(res, 400, { message: "invalid" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const id = await client.addMonitor({ name: "app", ignored: false, groupName: "Standalone" });

    assert.equal(id, null);
  });

  it("returns null when the response has no numeric id", async (t) => {
    const stub = await startStub((_req, res) => json(res, 201, { name: "app" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const id = await client.addMonitor({ name: "app", ignored: false, groupName: "Standalone" });

    assert.equal(id, null);
  });

  it("rethrows KuvaszApiError on fatal auth or read-only statuses", async (t) => {
    for (const status of [401, 403, 405]) {
      const stub = await startStub((_req, res) => json(res, status, { message: "denied" }));
      t.after(stub.close);

      const client = new KuvaszClient(baseConfig(stub.url));
      await assert.rejects(
        () => client.addMonitor({ name: "app", ignored: false, groupName: "Standalone" }),
        (err) => err instanceof KuvaszApiError && err.status === status,
      );
    }
  });
});

describe("KuvaszClient.deleteMonitor", () => {
  it("deletes by id and treats 204 as success", async (t) => {
    const stub = await startStub((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const ok = await client.deleteMonitor(7, "old-app");

    assert.equal(ok, true);
    assert.equal(stub.requests.length, 1);
    assert.equal(stub.requests[0].method, "DELETE");
    assert.equal(stub.requests[0].url, "/api/v2/docker-monitors/7");
    assert.equal(stub.requests[0].headers["x-api-key"], "test-api-key");
  });

  it("returns false when the API returns an error status", async (t) => {
    const stub = await startStub((_req, res) => json(res, 500, { message: "boom" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const ok = await client.deleteMonitor(7, "old-app");

    assert.equal(ok, false);
  });

  it("rethrows KuvaszApiError on fatal auth or read-only statuses", async (t) => {
    const stub = await startStub((_req, res) => json(res, 405, { message: "read-only" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    await assert.rejects(
      () => client.deleteMonitor(7, "old-app"),
      (err) => err instanceof KuvaszApiError && err.status === 405,
    );
  });
});
