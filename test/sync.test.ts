import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MANAGED_BY_VALUE } from "../src/fleet.js";
import { createSyncFleet, DockerSource, KuvaszTarget, verifyDockerHostWithRetry } from "../src/sync.js";
import { KuvaszApiError } from "../src/kuvasz.js";
import { ContainerInfo, FleetConfig, KuvaszDockerMonitor } from "../src/types.js";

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

const container = (name: string, ignored = false): ContainerInfo => ({
  name,
  ignored,
  groupName: "Standalone",
});

const managedMonitor = (id: number, name: string): KuvaszDockerMonitor => ({
  id,
  name,
  dockerHost: "local",
  container: name,
  metaValues: { managedBy: MANAGED_BY_VALUE },
});

describe("createSyncFleet", () => {
  it("deletes stale monitors before adding new ones and skips ignored containers", async () => {
    const events: string[] = [];
    const docker: DockerSource = {
      async getContainers() {
        return [container("new-a"), container("ignored-app", true), container("kept"), container("new-b")];
      },
    };
    const kuvasz: KuvaszTarget = {
      async verifyDockerHost() {},
      async getMonitors() {
        return [managedMonitor(1, "stale-a"), managedMonitor(2, "kept"), managedMonitor(3, "stale-b")];
      },
      async deleteMonitor(id, name) {
        events.push(`delete:${id}:${name}`);
        return true;
      },
      async addMonitor(c) {
        events.push(`add:${c.name}`);
        return 100;
      },
    };

    const { syncFleet } = createSyncFleet(baseConfig(), docker, kuvasz);
    await syncFleet();

    assert.deepEqual(events, ["delete:1:stale-a", "delete:3:stale-b", "add:new-a", "add:new-b"]);
  });

  it("skips deleting stale monitors when autoDeregister is false", async () => {
    const events: string[] = [];
    const docker: DockerSource = {
      async getContainers() {
        return [container("new-a")];
      },
    };
    const kuvasz: KuvaszTarget = {
      async verifyDockerHost() {},
      async getMonitors() {
        return [managedMonitor(1, "stale-a")];
      },
      async deleteMonitor(id, name) {
        events.push(`delete:${id}:${name}`);
        return true;
      },
      async addMonitor(c) {
        events.push(`add:${c.name}`);
        return 10;
      },
    };

    const { syncFleet } = createSyncFleet(baseConfig({ autoDeregister: false }), docker, kuvasz);
    await syncFleet();

    assert.deepEqual(events, ["add:new-a"]);
  });

  it("ignores concurrent calls while a sync is already in flight", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const docker: DockerSource = {
      async getContainers() {
        calls++;
        await gate;
        return [];
      },
    };
    const kuvasz: KuvaszTarget = {
      async verifyDockerHost() {},
      async getMonitors() {
        return [];
      },
      async addMonitor() {
        return 1;
      },
      async deleteMonitor() {
        return true;
      },
    };

    const { syncFleet, getInFlight } = createSyncFleet(baseConfig(), docker, kuvasz);
    const first = syncFleet();
    assert.ok(getInFlight() !== null);
    await syncFleet();
    assert.equal(calls, 1);

    release();
    await first;
    assert.equal(getInFlight(), null);

    await syncFleet();
    assert.equal(calls, 2);
  });

  it("short-circuits remaining deletes and adds on fatal 401/403/405 errors", async () => {
    for (const status of [401, 403, 405]) {
      const events: string[] = [];
      const docker: DockerSource = {
        async getContainers() {
          return [container("new-a"), container("new-b")];
        },
      };
      const kuvasz: KuvaszTarget = {
        async verifyDockerHost() {},
        async getMonitors() {
          return [managedMonitor(1, "stale-a"), managedMonitor(2, "stale-b")];
        },
        async deleteMonitor(id, name) {
          events.push(`delete:${id}:${name}`);
          throw new KuvaszApiError(status, "fatal");
        },
        async addMonitor(c) {
          events.push(`add:${c.name}`);
          return 1;
        },
      };

      const { syncFleet } = createSyncFleet(baseConfig(), docker, kuvasz);
      await syncFleet();

      assert.deepEqual(events, ["delete:1:stale-a"]);
    }

    const addEvents: string[] = [];
    const docker: DockerSource = {
      async getContainers() {
        return [container("new-a"), container("new-b"), container("new-c")];
      },
    };
    const kuvasz: KuvaszTarget = {
      async verifyDockerHost() {},
      async getMonitors() {
        return [];
      },
      async deleteMonitor() {
        return true;
      },
      async addMonitor(c) {
        addEvents.push(`add:${c.name}`);
        throw new KuvaszApiError(405, "read-only");
      },
    };

    const { syncFleet } = createSyncFleet(baseConfig(), docker, kuvasz);
    await syncFleet();

    assert.deepEqual(addEvents, ["add:new-a"]);
  });

  it("tracks monitor id 0 as created so duplicate container names are not added twice", async () => {
    const added: string[] = [];
    const docker: DockerSource = {
      async getContainers() {
        return [container("dup"), container("dup")];
      },
    };
    const kuvasz: KuvaszTarget = {
      async verifyDockerHost() {},
      async getMonitors() {
        return [];
      },
      async deleteMonitor() {
        return true;
      },
      async addMonitor(c) {
        added.push(c.name);
        return 0;
      },
    };

    const { syncFleet } = createSyncFleet(baseConfig(), docker, kuvasz);
    await syncFleet();

    assert.deepEqual(added, ["dup"]);
  });
});

describe("verifyDockerHostWithRetry", () => {
  it("retries transient startup errors with exponential backoff until ready", async () => {
    let attempts = 0;
    const delays: number[] = [];

    await verifyDockerHostWithRetry(
      async () => {
        attempts++;
        if (attempts < 3) throw new Error("fetch failed: ECONNREFUSED");
      },
      {
        maxAttempts: 5,
        initialDelayMs: 100,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    assert.equal(attempts, 3);
    assert.deepEqual(delays, [100, 200]);
  });

  it("throws after exhausting maxAttempts on persistent transient errors", async () => {
    let attempts = 0;
    const delays: number[] = [];

    await assert.rejects(
      () =>
        verifyDockerHostWithRetry(
          async () => {
            attempts++;
            throw new Error("Kuvasz API HTTP 503: starting");
          },
          {
            maxAttempts: 3,
            initialDelayMs: 50,
            sleep: async (ms) => {
              delays.push(ms);
            },
          },
        ),
      /HTTP 503/,
    );

    assert.equal(attempts, 3);
    assert.deepEqual(delays, [50, 100]);
  });

  it("fails fast without retrying on fatal auth or missing host configuration errors", async () => {
    let authAttempts = 0;
    await assert.rejects(
      () =>
        verifyDockerHostWithRetry(
          async () => {
            authAttempts++;
            throw new KuvaszApiError(401, "unauthorized");
          },
          { maxAttempts: 5, initialDelayMs: 10, sleep: async () => {} },
        ),
      /HTTP 401/,
    );
    assert.equal(authAttempts, 1);

    let hostAttempts = 0;
    await assert.rejects(
      () =>
        verifyDockerHostWithRetry(
          async () => {
            hostAttempts++;
            throw new Error("Kuvasz Docker host 'local' is not configured (found: none).");
          },
          { maxAttempts: 5, initialDelayMs: 10, sleep: async () => {} },
        ),
      /is not configured/,
    );
    assert.equal(hostAttempts, 1);
  });
});
