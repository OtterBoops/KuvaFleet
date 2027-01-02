import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { buildMonitorPayload, DockerHostNotConfiguredError, isFatalKuvaszError, KuvaszApiError, KuvaszClient } from "../src/kuvasz.js";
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

  it("omits optional alerting and timeout fields when undefined and includes them when provided", () => {
    const minimal = buildMonitorPayload(payloadInput);
    assert.equal("integrations" in minimal, false);
    assert.equal("failureCountThreshold" in minimal, false);
    assert.equal("timeoutMs" in minimal, false);

    const full = buildMonitorPayload({
      ...payloadInput,
      integrations: ["slack:ops", "discord:alerts"],
      failureCountThreshold: 3,
      timeoutMs: 5000,
    });
    assert.deepEqual(full.integrations, ["slack:ops", "discord:alerts"]);
    assert.equal(full.failureCountThreshold, 3);
    assert.equal(full.timeoutMs, 5000);

    const emptyIntegrations = buildMonitorPayload({ ...payloadInput, integrations: [] });
    assert.deepEqual(emptyIntegrations.integrations, []);

    const clamped = buildMonitorPayload({ ...payloadInput, failureCountThreshold: 0, timeoutMs: -5 });
    assert.equal(clamped.failureCountThreshold, 1);
    assert.equal(clamped.timeoutMs, 1);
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

  it("reports 'none' when docker-hosts returns an empty list", async (t) => {
    const stub = await startStub((_req, res) => json(res, 200, []));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url, { kuvaszDockerHost: "local" }));
    await assert.rejects(
      () => client.verifyDockerHost(),
      (err) => err instanceof DockerHostNotConfiguredError && err.message.includes("(found: none)"),
    );
  });

  it("aborts verifyDockerHost when the caller signal aborts", async (t) => {
    const stub = await startStub((_req, _res) => {
      // Intentionally stall
    });
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Shutdown requested")), 25);
    t.after(() => clearTimeout(timer));

    await assert.rejects(() => client.verifyDockerHost(controller.signal), /Shutdown requested|abort/i);
  });

  it("rejects when a Kuvasz request exceeds requestTimeoutMs", async (t) => {
    const stub = await startStub((_req, _res) => {
      // Intentionally stall
    });
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url), { requestTimeoutMs: 40 });
    await assert.rejects(() => client.verifyDockerHost(), /timeout|aborted/i);
  });

  it("rejects 204 empty responses as non-array on verifyDockerHost", async (t) => {
    const stub = await startStub((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    await assert.rejects(() => client.verifyDockerHost(), /non-array docker-hosts response/);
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

  it("rejects when docker-monitors returns a non-array payload", async (t) => {
    const stub = await startStub((_req, res) => json(res, 200, { monitors: [] }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    await assert.rejects(() => client.getMonitors(), /non-array docker-monitors response/);
  });

  it("rejects when docker-monitors returns an empty 200 body or non-JSON", async (t) => {
    const emptyStub = await startStub((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end();
    });
    t.after(emptyStub.close);

    await assert.rejects(() => new KuvaszClient(baseConfig(emptyStub.url)).getMonitors(), /non-array docker-monitors response/);

    const htmlStub = await startStub((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("not json");
    });
    t.after(htmlStub.close);

    await assert.rejects(() => new KuvaszClient(baseConfig(htmlStub.url)).getMonitors(), /non-JSON response \(HTTP 200\): not json/);
  });

  it("rejects when getMonitors times out", async (t) => {
    const stub = await startStub((_req, _res) => {
      // Intentionally stall
    });
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url), { requestTimeoutMs: 40 });
    await assert.rejects(() => client.getMonitors(), /timeout|aborted/i);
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

  it("applies global defaults and lets per-container labels override them", async (t) => {
    const stub = await startStub((_req, res) => json(res, 201, { id: 99, name: "app" }));
    t.after(stub.close);

    const client = new KuvaszClient(
      baseConfig(stub.url, {
        defaultInterval: 90,
        defaultIntegrations: ["slack:default"],
        failureCountThreshold: 2,
        timeoutMs: 4000,
        metricsHistoryEnabled: true,
        restartAlertEnabled: true,
      }),
    );

    await client.addMonitor({
      name: "inherited",
      ignored: false,
      groupName: "ops",
    });

    await client.addMonitor({
      name: "overridden",
      ignored: false,
      groupName: "ops",
      interval: 15,
      integrations: [],
      failureCountThreshold: 5,
      timeoutMs: 10_000,
      metricsHistoryEnabled: false,
      restartAlertEnabled: false,
    });

    assert.equal(stub.requests.length, 2);
    assert.deepEqual(JSON.parse(stub.requests[0].body), {
      name: "inherited",
      dockerHost: "local",
      container: "inherited",
      category: "ops",
      uptimeCheckInterval: 90,
      enabled: true,
      metricsHistoryEnabled: true,
      restartAlertEnabled: true,
      integrations: ["slack:default"],
      failureCountThreshold: 2,
      timeoutMs: 4000,
      metaValues: { managedBy: "kuvafleet" },
    });
    assert.deepEqual(JSON.parse(stub.requests[1].body), {
      name: "overridden",
      dockerHost: "local",
      container: "overridden",
      category: "ops",
      uptimeCheckInterval: 15,
      enabled: true,
      metricsHistoryEnabled: false,
      restartAlertEnabled: false,
      integrations: [],
      failureCountThreshold: 5,
      timeoutMs: 10_000,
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

  it("returns null when the response has no numeric id or is empty 204", async (t) => {
    const noId = await startStub((_req, res) => json(res, 201, { name: "app" }));
    t.after(noId.close);

    assert.equal(await new KuvaszClient(baseConfig(noId.url)).addMonitor({ name: "app", ignored: false, groupName: "Standalone" }), null);

    const empty = await startStub((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    t.after(empty.close);

    assert.equal(await new KuvaszClient(baseConfig(empty.url)).addMonitor({ name: "app", ignored: false, groupName: "Standalone" }), null);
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

describe("KuvaszClient.updateMonitor", () => {
  it("sends PATCH with JSON content-type and patch body", async (t) => {
    const stub = await startStub((_req, res) => json(res, 200, { id: 42, name: "Production API" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const ok = await client.updateMonitor(42, { name: "Production API", uptimeCheckInterval: 30 }, "app");

    assert.equal(ok, true);
    assert.equal(stub.requests.length, 1);
    const [req] = stub.requests;
    assert.equal(req.method, "PATCH");
    assert.equal(req.url, "/api/v2/docker-monitors/42");
    assert.equal(req.headers["x-api-key"], "test-api-key");
    assert.equal(req.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(req.body), { name: "Production API", uptimeCheckInterval: 30 });
  });

  it("returns false when the API returns a non-fatal error status", async (t) => {
    const stub = await startStub((_req, res) => json(res, 400, { message: "invalid" }));
    t.after(stub.close);

    const client = new KuvaszClient(baseConfig(stub.url));
    const ok = await client.updateMonitor(42, { category: "Backend" });

    assert.equal(ok, false);
  });

  it("rethrows KuvaszApiError on fatal auth or read-only statuses", async (t) => {
    for (const status of [401, 403, 405]) {
      const stub = await startStub((_req, res) => json(res, status, { message: "denied" }));
      t.after(stub.close);

      const client = new KuvaszClient(baseConfig(stub.url));
      await assert.rejects(
        () => client.updateMonitor(42, { metricsHistoryEnabled: true }, "app"),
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
    for (const status of [401, 403, 405]) {
      const stub = await startStub((_req, res) => json(res, status, { message: "denied" }));
      t.after(stub.close);

      const client = new KuvaszClient(baseConfig(stub.url));
      await assert.rejects(
        () => client.deleteMonitor(7, "old-app"),
        (err) => err instanceof KuvaszApiError && err.status === status,
      );
    }
  });

  it("returns null/false on network errors for addMonitor, updateMonitor, and deleteMonitor", async () => {
    const stub = await startStub((_req, res) => json(res, 200, {}));
    const unreachableUrl = stub.url;
    await stub.close();

    const client = new KuvaszClient(baseConfig(unreachableUrl));
    assert.equal(await client.addMonitor({ name: "app", ignored: false, groupName: "Standalone" }), null);
    assert.equal(await client.updateMonitor(7, { category: "Ops" }, "app"), false);
    assert.equal(await client.deleteMonitor(7, "app"), false);
  });
});

describe("isFatalKuvaszError", () => {
  it("matches only KuvaszApiError with 401, 403, or 405", () => {
    assert.equal(isFatalKuvaszError(new KuvaszApiError(401, "unauth")), true);
    assert.equal(isFatalKuvaszError(new KuvaszApiError(403, "forbidden")), true);
    assert.equal(isFatalKuvaszError(new KuvaszApiError(405, "read-only")), true);
    assert.equal(isFatalKuvaszError(new KuvaszApiError(400, "bad")), false);
    assert.equal(isFatalKuvaszError(new KuvaszApiError(404, "not found")), false);
    assert.equal(isFatalKuvaszError(new KuvaszApiError(500, "boom")), false);
    assert.equal(isFatalKuvaszError(new Error("Kuvasz API HTTP 401")), false);
    assert.equal(isFatalKuvaszError(null), false);
  });
});
