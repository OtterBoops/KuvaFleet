import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MANAGED_BY_VALUE, isManagedMonitor, planMonitorSync } from "../src/fleet.js";
import { KuvaszDockerMonitor } from "../src/types.js";

const LOCAL_HOST = "local";
const REMOTE_HOST = "remote";

const dockerMonitor = (id: number, container: string, extra: Partial<KuvaszDockerMonitor> = {}): KuvaszDockerMonitor => ({
  id,
  name: container,
  dockerHost: LOCAL_HOST,
  container,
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

describe("planMonitorSync", () => {
  it("deletes a KuvaFleet monitor whose container is gone", () => {
    const plan = planMonitorSync([managed(4, "old-app")], new Set(["new-app"]), LOCAL_HOST);

    assert.deepEqual(plan.stale, [{ id: 4, container: "old-app" }]);
    assert.equal(plan.byContainer.size, 0);
  });

  it("leaves a hand-made monitor for a missing or ignored container alone", () => {
    const plan = planMonitorSync([dockerMonitor(5, "my-own")], new Set<string>(), LOCAL_HOST);

    assert.deepEqual(plan.stale, []);
    assert.equal(plan.byContainer.size, 0);
  });

  it("reserves a hand-made monitor for an active container by name", () => {
    const plan = planMonitorSync([dockerMonitor(6, "app")], new Set(["app"]), LOCAL_HOST);

    assert.deepEqual(plan.stale, []);
    assert.equal(plan.byContainer.get("app"), 6);
  });

  it("deletes a managed monitor for a container hidden by an ignore rule", () => {
    const plan = planMonitorSync([managed(7, "buildx_buildkit_default0")], new Set<string>(), LOCAL_HOST);

    assert.deepEqual(plan.stale, [{ id: 7, container: "buildx_buildkit_default0" }]);
  });

  it("ignores monitors owned by another Docker host", () => {
    const monitors = [managed(8, "app", { dockerHost: REMOTE_HOST }), dockerMonitor(9, "other", { dockerHost: REMOTE_HOST })];
    const plan = planMonitorSync(monitors, new Set<string>(), LOCAL_HOST);

    assert.deepEqual(plan.stale, []);
    assert.equal(plan.byContainer.size, 0);
  });

  it("matches the configured Docker host name only", () => {
    const plan = planMonitorSync([managed(8, "app")], new Set(["app"]), "other-host");

    assert.deepEqual(plan.stale, []);
    assert.equal(plan.byContainer.size, 0);
  });

  it("skips monitors without a container", () => {
    const monitors = [managed(10, ""), { id: 11, name: "loose", dockerHost: LOCAL_HOST, container: "" }];

    const plan = planMonitorSync(monitors, new Set<string>(), LOCAL_HOST);
    assert.deepEqual(plan.stale, []);
    assert.equal(plan.byContainer.size, 0);
  });
});
