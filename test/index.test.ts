import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { DockerContainerEvent, EventStreamHandle, EventStreamOptions } from "../src/docker.js";
import { MainDockerClient, MainKuvaszClient, MainProcess, runMain } from "../src/index.js";
import { FleetConfig } from "../src/types.js";

const baseConfig = (overrides: Partial<FleetConfig> = {}): FleetConfig => ({
  kuvaszUrl: "http://kuvasz:8080",
  kuvaszApiKey: "test-api-key",
  kuvaszDockerHost: "local",
  dockerSocket: "/var/run/docker.sock",
  syncIntervalMs: 60_000,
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

const createFakeProcess = () => {
  const emitter = new EventEmitter();
  const exitCodes: number[] = [];
  const proc: MainProcess = {
    on(event, listener) {
      emitter.on(event, listener);
    },
    exit(code) {
      exitCodes.push(code);
    },
  };
  return {
    proc,
    exitCodes,
    emit(signal: "SIGTERM" | "SIGINT") {
      emitter.emit(signal);
    },
  };
};

const createStubClients = () => {
  let watchHandler: ((event: DockerContainerEvent) => void) | null = null;
  let watchOptions: EventStreamOptions | undefined;
  let watchCalls = 0;
  let watchStopped = 0;
  let getContainersCalls = 0;
  let verifyCalls = 0;

  const docker: MainDockerClient = {
    async getContainers() {
      getContainersCalls++;
      return [];
    },
    watchContainerEvents(onEvent, options): EventStreamHandle {
      watchCalls++;
      watchHandler = onEvent;
      watchOptions = options;
      return {
        stop() {
          watchStopped++;
        },
      };
    },
  };

  const kuvasz: MainKuvaszClient = {
    async verifyDockerHost() {
      verifyCalls++;
    },
    async getMonitors() {
      return [];
    },
    async addMonitor() {
      return 1;
    },
    async updateMonitor() {
      return true;
    },
    async deleteMonitor() {
      return true;
    },
  };

  return {
    docker,
    kuvasz,
    getWatchHandler: () => watchHandler,
    getWatchOptions: () => watchOptions,
    getWatchCalls: () => watchCalls,
    getWatchStopped: () => watchStopped,
    getContainersCalls: () => getContainersCalls,
    getVerifyCalls: () => verifyCalls,
  };
};

describe("runMain", () => {
  it("runs startup verification, initial sync, periodic interval, event triggers, and clean SIGTERM shutdown", async (t) => {
    const logs: string[] = [];
    t.mock.method(console, "log", (msg: string) => logs.push(msg));

    const fakeProc = createFakeProcess();
    const stubs = createStubClients();
    let triggerCount = 0;
    let debouncedStopCount = 0;

    t.after(() => fakeProc.emit("SIGTERM"));

    await runMain({
      loadConfig: () => baseConfig({ syncIntervalMs: 25, eventsEnabled: true }),
      createDockerClient: () => stubs.docker,
      createKuvaszClient: () => stubs.kuvasz,
      createDebouncedSync: () => ({
        trigger() {
          triggerCount++;
        },
        stop() {
          debouncedStopCount++;
        },
      }),
      proc: fakeProc.proc,
    });

    assert.equal(stubs.getVerifyCalls(), 1);
    assert.equal(stubs.getContainersCalls(), 1);
    assert.equal(stubs.getWatchCalls(), 1);

    const onEvent = stubs.getWatchHandler();
    const watchOptions = stubs.getWatchOptions();
    assert.ok(onEvent);

    onEvent({ status: "start", id: "abcdef1234567890", name: "web" });
    onEvent({ status: "die", id: "abcdef1234567890" });
    watchOptions?.onReconnect?.();

    assert.equal(triggerCount, 3);
    assert.ok(logs.some((line) => line.includes("Container event: start web")));
    assert.ok(logs.some((line) => line.includes("Container event: die abcdef123456")));

    // Wait for at least one periodic interval tick
    await new Promise((resolve) => setTimeout(resolve, 45));
    const callsBeforeShutdown = stubs.getContainersCalls();
    assert.ok(callsBeforeShutdown >= 2, `expected interval syncs, got ${callsBeforeShutdown}`);

    fakeProc.emit("SIGTERM");
    // Duplicate signal should be ignored
    fakeProc.emit("SIGINT");

    assert.deepEqual(fakeProc.exitCodes, [0]);
    assert.equal(stubs.getWatchStopped(), 1);
    assert.equal(debouncedStopCount, 1);

    // Ensure interval was cleared after shutdown
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(stubs.getContainersCalls(), callsBeforeShutdown);
  });

  it("skips watching container events when eventsEnabled is false and handles SIGINT", async (t) => {
    t.mock.method(console, "log", () => {});
    const fakeProc = createFakeProcess();
    const stubs = createStubClients();

    t.after(() => fakeProc.emit("SIGINT"));

    await runMain({
      loadConfig: () => baseConfig({ eventsEnabled: false, syncIntervalMs: 60_000 }),
      createDockerClient: () => stubs.docker,
      createKuvaszClient: () => stubs.kuvasz,
      proc: fakeProc.proc,
    });

    assert.equal(stubs.getWatchCalls(), 0);
    fakeProc.emit("SIGINT");
    assert.deepEqual(fakeProc.exitCodes, [0]);
  });

  it("aborts startup verification cleanly when SIGTERM arrives mid-verify", async (t) => {
    t.mock.method(console, "log", () => {});
    const fakeProc = createFakeProcess();
    const stubs = createStubClients();
    let seenSignal: AbortSignal | undefined;

    const kuvasz: MainKuvaszClient = {
      ...stubs.kuvasz,
      verifyDockerHost(signal) {
        seenSignal = signal;
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
        });
      },
    };

    const runPromise = runMain({
      loadConfig: () => baseConfig(),
      createDockerClient: () => stubs.docker,
      createKuvaszClient: () => kuvasz,
      proc: fakeProc.proc,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    fakeProc.emit("SIGTERM");
    await runPromise;

    assert.ok(seenSignal?.aborted);
    assert.deepEqual(fakeProc.exitCodes, [0]);
    assert.equal(stubs.getContainersCalls(), 0);
    assert.equal(stubs.getWatchCalls(), 0);
  });

  it("rethrows non-shutdown startup verification errors", async (t) => {
    t.mock.method(console, "log", () => {});
    const fakeProc = createFakeProcess();
    const stubs = createStubClients();

    await assert.rejects(
      () =>
        runMain({
          loadConfig: () => baseConfig(),
          createDockerClient: () => stubs.docker,
          createKuvaszClient: () => stubs.kuvasz,
          verifyDockerHostWithRetry: async () => {
            throw new Error("Kuvasz unreachable");
          },
          proc: fakeProc.proc,
        }),
      /Kuvasz unreachable/,
    );

    assert.deepEqual(fakeProc.exitCodes, []);
  });

  it("waits for an in-flight sync to finish before exiting on shutdown", async (t) => {
    t.mock.method(console, "log", () => {});
    const fakeProc = createFakeProcess();
    const stubs = createStubClients();

    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });

    const docker: MainDockerClient = {
      ...stubs.docker,
      async getContainers() {
        await syncGate;
        return [];
      },
    };

    const runPromise = runMain({
      loadConfig: () => baseConfig(),
      createDockerClient: () => docker,
      createKuvaszClient: () => stubs.kuvasz,
      proc: fakeProc.proc,
      shutdownGraceMs: 5000,
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    fakeProc.emit("SIGTERM");

    // Still waiting for in-flight sync
    assert.deepEqual(fakeProc.exitCodes, []);

    releaseSync();
    await runPromise;
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(fakeProc.exitCodes, [0]);
    assert.equal(stubs.getWatchCalls(), 0);
  });

  it("exits after shutdownGraceMs when an in-flight sync hangs", async (t) => {
    t.mock.method(console, "log", () => {});
    const fakeProc = createFakeProcess();
    const stubs = createStubClients();

    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    t.after(() => releaseSync());

    const docker: MainDockerClient = {
      ...stubs.docker,
      async getContainers() {
        await syncGate;
        return [];
      },
    };

    const runPromise = runMain({
      loadConfig: () => baseConfig(),
      createDockerClient: () => docker,
      createKuvaszClient: () => stubs.kuvasz,
      proc: fakeProc.proc,
      shutdownGraceMs: 30,
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    fakeProc.emit("SIGTERM");
    assert.deepEqual(fakeProc.exitCodes, []);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(fakeProc.exitCodes, [0]);

    // Resolving the hung sync afterwards should not trigger a second exit
    releaseSync();
    await runPromise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(fakeProc.exitCodes, [0]);
  });
});
