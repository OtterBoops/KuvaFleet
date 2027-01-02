import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MANAGED_BY_VALUE, SyncPlanConfig, diffMonitor, isManagedMonitor, planMonitorSync } from "../src/fleet.js";
import { ContainerInfo, KuvaszDockerMonitor } from "../src/types.js";

const LOCAL_HOST = "local";
const REMOTE_HOST = "remote";

const basePlanConfig = (overrides: Partial<SyncPlanConfig> = {}): SyncPlanConfig => ({
  kuvaszDockerHost: LOCAL_HOST,
  defaultInterval: 60,
  metricsHistoryEnabled: false,
  restartAlertEnabled: true,
  ...overrides,
});

const containerInfo = (name: string, extra: Partial<ContainerInfo> = {}): ContainerInfo => ({
  name,
  ignored: false,
  groupName: "Standalone",
  ...extra,
});

const dockerMonitor = (id: number, container: string, extra: Partial<KuvaszDockerMonitor> = {}): KuvaszDockerMonitor => ({
  id,
  name: container,
  dockerHost: LOCAL_HOST,
  container,
  category: "Standalone",
  uptimeCheckInterval: 60,
  metricsHistoryEnabled: false,
  restartAlertEnabled: true,
  ...extra,
});

const managed = (id: number, container: string, extra: Partial<KuvaszDockerMonitor> = {}): KuvaszDockerMonitor =>
  dockerMonitor(id, container, { metaValues: { managedBy: MANAGED_BY_VALUE }, ...extra });

describe("isManagedMonitor", () => {
  it("requires metaValues.managedBy to be kuvafleet", () => {
    assert.equal(isManagedMonitor(managed(1, "app")), true);
    assert.equal(isManagedMonitor(dockerMonitor(2, "app")), false);
    assert.equal(isManagedMonitor(dockerMonitor(3, "app", { metaValues: { managedBy: "someone-else" } })), false);
    assert.equal(isManagedMonitor(dockerMonitor(4, "app", { metaValues: {} })), false);
  });
});

describe("diffMonitor", () => {
  it("returns null when the monitor already matches desired state", () => {
    assert.equal(diffMonitor(managed(1, "app"), containerInfo("app"), basePlanConfig()), null);
  });

  it("diffs name, category, interval, metricsHistoryEnabled and restartAlertEnabled", () => {
    const patch = diffMonitor(
      managed(1, "app", {
        name: "app",
        category: "OldGroup",
        uptimeCheckInterval: 60,
        metricsHistoryEnabled: false,
        restartAlertEnabled: true,
      }),
      containerInfo("app", {
        customName: "Production API",
        groupName: "Backend",
        interval: 30,
      }),
      basePlanConfig({ metricsHistoryEnabled: true, restartAlertEnabled: false }),
    );

    assert.deepEqual(patch, {
      name: "Production API",
      category: "Backend",
      uptimeCheckInterval: 30,
      metricsHistoryEnabled: true,
      restartAlertEnabled: false,
    });
  });

  it("reverts name to container name and interval to default 60 when labels are removed", () => {
    const patch = diffMonitor(managed(1, "app", { name: "Custom Name", uptimeCheckInterval: 120 }), containerInfo("app"), basePlanConfig());

    assert.deepEqual(patch, { name: "app", uptimeCheckInterval: 60 });
  });

  it("leaves Kuvasz defaults and global integrations untouched when neither label nor global default is set", () => {
    const patch = diffMonitor(
      managed(1, "app", {
        integrations: ["slack:global"],
        failureCountThreshold: 5,
        timeoutMs: 12_000,
      }),
      containerInfo("app"),
      basePlanConfig(),
    );

    assert.equal(patch, null);

    const explicitClear = diffMonitor(
      managed(1, "app", {
        integrations: ["slack:global"],
        failureCountThreshold: 5,
        timeoutMs: 12_000,
      }),
      containerInfo("app", { integrations: [] }),
      basePlanConfig({ failureCountThreshold: 2, timeoutMs: 3000 }),
    );

    assert.deepEqual(explicitClear, {
      integrations: [],
      failureCountThreshold: 2,
      timeoutMs: 3000,
    });
  });

  it("updates category when the existing monitor has a null category", () => {
    const patch = diffMonitor(managed(1, "app", { category: null }), containerInfo("app", { groupName: "Homelab" }), basePlanConfig());

    assert.deepEqual(patch, { category: "Homelab" });
  });

  it("does not emit patches for optional fields omitted by the API response", () => {
    const minimal: KuvaszDockerMonitor = {
      id: 1,
      name: "app",
      dockerHost: LOCAL_HOST,
      container: "app",
      category: "Standalone",
      metaValues: { managedBy: MANAGED_BY_VALUE },
    };

    assert.equal(diffMonitor(minimal, containerInfo("app"), basePlanConfig({ metricsHistoryEnabled: true })), null);
  });

  it("diffs integrations (order-insensitively), failureCountThreshold, timeoutMs, and per-container flag overrides", () => {
    const unchanged = diffMonitor(
      managed(1, "app", {
        integrations: ["discord:alerts", "slack:ops"],
        failureCountThreshold: 3,
        timeoutMs: 5000,
        metricsHistoryEnabled: true,
        restartAlertEnabled: false,
      }),
      containerInfo("app", {
        integrations: ["slack:ops", "discord:alerts"],
        failureCountThreshold: 3,
        timeoutMs: 5000,
        metricsHistoryEnabled: true,
        restartAlertEnabled: false,
      }),
      basePlanConfig({ metricsHistoryEnabled: false, restartAlertEnabled: true }),
    );
    assert.equal(unchanged, null);

    const patch = diffMonitor(
      managed(1, "app", {
        uptimeCheckInterval: 60,
        integrations: ["slack:old"],
        failureCountThreshold: 1,
        timeoutMs: 2000,
        metricsHistoryEnabled: false,
        restartAlertEnabled: true,
      }),
      containerInfo("app", {
        integrations: ["slack:ops"],
        failureCountThreshold: 4,
        timeoutMs: 8000,
        metricsHistoryEnabled: true,
        restartAlertEnabled: false,
      }),
      basePlanConfig({ defaultInterval: 90 }),
    );
    assert.deepEqual(patch, {
      uptimeCheckInterval: 90,
      integrations: ["slack:ops"],
      failureCountThreshold: 4,
      timeoutMs: 8000,
      metricsHistoryEnabled: true,
      restartAlertEnabled: false,
    });
  });
});

describe("planMonitorSync", () => {
  it("deletes a KuvaFleet monitor whose container is gone", () => {
    const plan = planMonitorSync([managed(4, "old-app")], [containerInfo("new-app")], basePlanConfig());

    assert.deepEqual(plan.stale, [{ id: 4, container: "old-app" }]);
    assert.deepEqual(plan.toUpdate, []);
    assert.equal(plan.monitored.size, 0);
  });

  it("leaves a hand-made monitor for a missing or ignored container alone", () => {
    const plan = planMonitorSync([dockerMonitor(5, "my-own")], [], basePlanConfig());

    assert.deepEqual(plan.stale, []);
    assert.deepEqual(plan.toUpdate, []);
    assert.equal(plan.monitored.size, 0);
  });

  it("reserves a hand-made monitor for an active container without scheduling updates even when fields differ", () => {
    const handMade = dockerMonitor(6, "app", {
      name: "Handcrafted Name",
      category: "Custom",
      uptimeCheckInterval: 300,
      metricsHistoryEnabled: true,
      restartAlertEnabled: false,
    });
    const plan = planMonitorSync(
      [handMade],
      [containerInfo("app", { customName: "Label Name", groupName: "Backend", interval: 15 })],
      basePlanConfig(),
    );

    assert.deepEqual(plan.stale, []);
    assert.deepEqual(plan.toUpdate, []);
    assert.equal(plan.monitored.has("app"), true);
  });

  it("schedules minimal patches for drifted managed monitors", () => {
    const plan = planMonitorSync(
      [managed(1, "unchanged"), managed(2, "drifted", { category: "OldGroup", uptimeCheckInterval: 60 })],
      [containerInfo("unchanged"), containerInfo("drifted", { groupName: "NewGroup", interval: 15 })],
      basePlanConfig(),
    );

    assert.deepEqual(plan.stale, []);
    assert.equal(plan.monitored.has("unchanged"), true);
    assert.equal(plan.monitored.has("drifted"), true);
    assert.deepEqual(plan.toUpdate, [{ id: 2, container: "drifted", patch: { category: "NewGroup", uptimeCheckInterval: 15 } }]);
  });

  it("deletes a managed monitor for a container hidden by an ignore rule", () => {
    const plan = planMonitorSync([managed(7, "buildx_buildkit_default0")], [], basePlanConfig());

    assert.deepEqual(plan.stale, [{ id: 7, container: "buildx_buildkit_default0" }]);
    assert.deepEqual(plan.toUpdate, []);
  });

  it("ignores monitors owned by another Docker host", () => {
    const monitors = [managed(8, "app", { dockerHost: REMOTE_HOST }), dockerMonitor(9, "other", { dockerHost: REMOTE_HOST })];
    const plan = planMonitorSync(monitors, [containerInfo("app", { customName: "Changed" })], basePlanConfig());

    assert.deepEqual(plan.stale, []);
    assert.deepEqual(plan.toUpdate, []);
    assert.equal(plan.monitored.size, 0);
  });

  it("skips monitors without a container", () => {
    const monitors = [managed(10, ""), { id: 11, name: "loose", dockerHost: LOCAL_HOST, container: "" }];

    const plan = planMonitorSync(monitors, [], basePlanConfig());
    assert.deepEqual(plan.stale, []);
    assert.deepEqual(plan.toUpdate, []);
    assert.equal(plan.monitored.size, 0);
  });

  it("deduplicates multiple managed monitors for the same container by keeping the lowest id", () => {
    const monitors = [
      managed(20, "app", { category: "OldGroup" }),
      managed(10, "app", { category: "OldGroup" }),
      managed(30, "app", { category: "NewGroup" }),
    ];

    const plan = planMonitorSync(monitors, [containerInfo("app", { groupName: "NewGroup" })], basePlanConfig());

    assert.equal(plan.monitored.has("app"), true);
    assert.deepEqual(plan.toUpdate, [{ id: 10, container: "app", patch: { category: "NewGroup" } }]);
    assert.deepEqual(plan.stale, [
      { id: 20, container: "app" },
      { id: 30, container: "app" },
    ]);
  });

  it("marks managed duplicates stale when a hand-made monitor exists for the same container", () => {
    const handMade = dockerMonitor(5, "app", { name: "Manual", category: "Custom" });
    const managedDup = managed(12, "app", { category: "OldGroup" });

    for (const ordered of [
      [handMade, managedDup],
      [managedDup, handMade],
    ]) {
      const plan = planMonitorSync(ordered, [containerInfo("app", { groupName: "NewGroup" })], basePlanConfig());
      assert.equal(plan.monitored.has("app"), true);
      assert.deepEqual(plan.toUpdate, []);
      assert.deepEqual(plan.stale, [{ id: 12, container: "app" }]);
    }
  });
});
