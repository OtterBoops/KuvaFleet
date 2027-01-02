import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  loadConfig,
  parseDefaultIntegrations,
  parseDefaultIntervalSec,
  parseEventDebounceMs,
  parseFlag,
  parseIgnoreGroups,
  parseIgnoreList,
  parseIntegrationsList,
  parseIntervalSec,
  parseOptionalFlag,
  parseOptionalPositiveInt,
} from "../src/config.js";

describe("parseIgnoreList", () => {
  it("falls back to the kuvasz,kuvasz-db,kuvafleet defaults when unset", () => {
    const patterns = parseIgnoreList(undefined);
    assert.deepEqual(
      patterns.map((p) => p.source),
      ["^kuvasz$", "^kuvasz-db$", "^kuvafleet$"],
    );
    assert.ok(patterns.some((p) => p.test("KUVASZ")));
    assert.ok(!patterns[0].test("kuvasz-2"));
  });

  it("returns an empty list for an empty value", () => {
    assert.deepEqual(
      parseIgnoreList("").map((p) => p.source),
      [],
    );
  });

  it("returns an empty list for a whitespace-only value", () => {
    assert.deepEqual(
      parseIgnoreList("   ").map((p) => p.source),
      [],
    );
  });

  it("splits on commas and trims entries", () => {
    const patterns = parseIgnoreList(" foo , bar ");
    assert.deepEqual(
      patterns.map((p) => p.source),
      ["^foo$", "^bar$"],
    );
  });

  it("supports wildcards", () => {
    const [pattern] = parseIgnoreList("*-dev");
    assert.equal(pattern.source, "^.*-dev$");
    assert.ok(pattern.test("api-dev"));
    assert.ok(!pattern.test("dev-api"));
  });

  it("escapes regex metacharacters so they match literally", () => {
    const [pattern] = parseIgnoreList("foo.bar");
    assert.equal(pattern.source, "^foo\\.bar$");
    assert.ok(pattern.test("Foo.Bar"));
    assert.ok(!pattern.test("fooXbar"));
    assert.ok(!pattern.test("fooXbar2"));
  });

  it("matches case-insensitively", () => {
    const [pattern] = parseIgnoreList("MyApp");
    assert.ok(pattern.test("myapp"));
    assert.ok(pattern.test("MYAPP"));
  });

  it("treats a lone wildcard as match-everything", () => {
    const [pattern] = parseIgnoreList("*");
    assert.ok(pattern.test("anything"));
    assert.ok(pattern.test(""));
  });
});

describe("parseIgnoreGroups", () => {
  it("returns an empty list when unset, empty, or whitespace-only", () => {
    assert.deepEqual(parseIgnoreGroups(undefined), []);
    assert.deepEqual(parseIgnoreGroups(""), []);
    assert.deepEqual(parseIgnoreGroups("   "), []);
  });

  it("parses comma-separated wildcards case-insensitively and escapes regex metacharacters", () => {
    const patterns = parseIgnoreGroups(" dev-* , my.project ");
    assert.deepEqual(
      patterns.map((p) => p.source),
      ["^dev-.*$", "^my\\.project$"],
    );
    assert.ok(patterns[0].test("DEV-stack"));
    assert.ok(!patterns[0].test("stack-dev"));
    assert.ok(patterns[1].test("My.Project"));
    assert.ok(!patterns[1].test("myXproject"));
  });
});

describe("parseIntervalSec", () => {
  it("returns the raw value when in range", () => {
    assert.equal(parseIntervalSec("30"), 30);
    assert.equal(parseIntervalSec("45"), 45);
  });

  it("falls back to 30 for non-numeric input", () => {
    assert.equal(parseIntervalSec("abc"), 30);
    assert.equal(parseIntervalSec("s30"), 30);
  });

  it("falls back to 30 for values with units or trailing characters", () => {
    assert.equal(parseIntervalSec("2m"), 30);
    assert.equal(parseIntervalSec("10min"), 30);
    assert.equal(parseIntervalSec("30s"), 30);
    assert.equal(parseIntervalSec("1.5"), 30);
  });

  it("falls back to 30 for empty input", () => {
    assert.equal(parseIntervalSec(""), 30);
    assert.equal(parseIntervalSec("   "), 30);
    assert.equal(parseIntervalSec(undefined), 30);
  });

  it("falls back to 30 for zero and negative values", () => {
    assert.equal(parseIntervalSec("0"), 30);
    assert.equal(parseIntervalSec("-5"), 30);
  });

  it("clamps to the 5 second floor", () => {
    assert.equal(parseIntervalSec("1"), 5);
    assert.equal(parseIntervalSec("4"), 5);
    assert.equal(parseIntervalSec("5"), 5);
  });

  it("clamps to the 2147483 second ceiling", () => {
    assert.equal(parseIntervalSec("3000000"), 2147483);
    assert.equal(parseIntervalSec("2147483"), 2147483);
    assert.equal(parseIntervalSec("999999999999999999999999999999"), 2147483);
  });

  it("trims surrounding whitespace", () => {
    assert.equal(parseIntervalSec("  60  "), 60);
  });
});

describe("parseDefaultIntervalSec", () => {
  it("returns the raw value when in range", () => {
    assert.equal(parseDefaultIntervalSec("5"), 5);
    assert.equal(parseDefaultIntervalSec("120"), 120);
    assert.equal(parseDefaultIntervalSec("  90  "), 90);
  });

  it("falls back to 60 for unset, blank, zero, negative, or non-numeric input", () => {
    assert.equal(parseDefaultIntervalSec(undefined), 60);
    assert.equal(parseDefaultIntervalSec(""), 60);
    assert.equal(parseDefaultIntervalSec("   "), 60);
    assert.equal(parseDefaultIntervalSec("0"), 60);
    assert.equal(parseDefaultIntervalSec("-5"), 60);
    assert.equal(parseDefaultIntervalSec("2m"), 60);
    assert.equal(parseDefaultIntervalSec("abc"), 60);
  });

  it("clamps to [5, 2147483]", () => {
    assert.equal(parseDefaultIntervalSec("1"), 5);
    assert.equal(parseDefaultIntervalSec("4"), 5);
    assert.equal(parseDefaultIntervalSec("3000000"), 2_147_483);
  });
});

describe("parseIntegrationsList and parseDefaultIntegrations", () => {
  it("splits, trims, drops empties, and deduplicates preserving order", () => {
    assert.deepEqual(parseIntegrationsList(" slack:ops , discord:alerts , , slack:ops "), ["slack:ops", "discord:alerts"]);
    assert.deepEqual(parseIntegrationsList(""), []);
    assert.deepEqual(parseIntegrationsList(" ,  , "), []);
  });

  it("returns undefined for unset or empty DEFAULT_INTEGRATIONS", () => {
    assert.equal(parseDefaultIntegrations(undefined), undefined);
    assert.equal(parseDefaultIntegrations(""), undefined);
    assert.equal(parseDefaultIntegrations("  ,  "), undefined);
    assert.deepEqual(parseDefaultIntegrations("slack:ops, email:oncall"), ["slack:ops", "email:oncall"]);
  });
});

describe("parseOptionalPositiveInt", () => {
  it("returns undefined for unset, blank, zero, negative, or non-numeric input", () => {
    assert.equal(parseOptionalPositiveInt("X", undefined), undefined);
    assert.equal(parseOptionalPositiveInt("X", ""), undefined);
    assert.equal(parseOptionalPositiveInt("X", "   "), undefined);
    assert.equal(parseOptionalPositiveInt("X", "0"), undefined);
    assert.equal(parseOptionalPositiveInt("X", "-1"), undefined);
    assert.equal(parseOptionalPositiveInt("X", "1.5"), undefined);
    assert.equal(parseOptionalPositiveInt("X", "5s"), undefined);
    assert.equal(parseOptionalPositiveInt("X", "abc"), undefined);
  });

  it("parses positive integers and clamps to 2147483647", () => {
    assert.equal(parseOptionalPositiveInt("X", "1"), 1);
    assert.equal(parseOptionalPositiveInt("X", "  5000  "), 5000);
    assert.equal(parseOptionalPositiveInt("X", "2147483647"), 2_147_483_647);
    assert.equal(parseOptionalPositiveInt("X", "999999999999999"), 2_147_483_647);
  });
});

describe("parseOptionalFlag", () => {
  it("parses truthy and falsey tokens and returns undefined otherwise", () => {
    assert.equal(parseOptionalFlag("true"), true);
    assert.equal(parseOptionalFlag(" YES "), true);
    assert.equal(parseOptionalFlag("1"), true);
    assert.equal(parseOptionalFlag("on"), true);
    assert.equal(parseOptionalFlag("false"), false);
    assert.equal(parseOptionalFlag(" NO "), false);
    assert.equal(parseOptionalFlag("0"), false);
    assert.equal(parseOptionalFlag("off"), false);
    assert.equal(parseOptionalFlag(undefined), undefined);
    assert.equal(parseOptionalFlag(""), undefined);
    assert.equal(parseOptionalFlag("maybe"), undefined);
  });
});

describe("parseEventDebounceMs", () => {
  it("returns the raw value when in range", () => {
    assert.equal(parseEventDebounceMs("100"), 100);
    assert.equal(parseEventDebounceMs("2000"), 2000);
    assert.equal(parseEventDebounceMs("60000"), 60_000);
  });

  it("falls back to 2000 for unset, blank, zero, negative, or non-numeric input", () => {
    assert.equal(parseEventDebounceMs(undefined), 2000);
    assert.equal(parseEventDebounceMs(""), 2000);
    assert.equal(parseEventDebounceMs("   "), 2000);
    assert.equal(parseEventDebounceMs("0"), 2000);
    assert.equal(parseEventDebounceMs("-10"), 2000);
    assert.equal(parseEventDebounceMs("2s"), 2000);
    assert.equal(parseEventDebounceMs("abc"), 2000);
  });

  it("clamps to [100, 60000]", () => {
    assert.equal(parseEventDebounceMs("1"), 100);
    assert.equal(parseEventDebounceMs("99"), 100);
    assert.equal(parseEventDebounceMs("60001"), 60_000);
    assert.equal(parseEventDebounceMs("999999999999999999999999"), 60_000);
  });
});

describe("parseFlag", () => {
  it("returns the fallback for unset or blank values", () => {
    assert.equal(parseFlag("X", undefined, true), true);
    assert.equal(parseFlag("X", undefined, false), false);
    assert.equal(parseFlag("X", "", true), true);
    assert.equal(parseFlag("X", "   ", false), false);
  });

  it("parses falsey tokens", () => {
    for (const raw of ["off", "false", "0", "no", "OFF", "False", " No "]) {
      assert.equal(parseFlag("X", raw, true), false, `expected ${JSON.stringify(raw)} to be false`);
    }
  });

  it("parses truthy tokens", () => {
    for (const raw of ["on", "true", "1", "yes", "ON", "True", " Yes "]) {
      assert.equal(parseFlag("X", raw, false), true, `expected ${JSON.stringify(raw)} to be true`);
    }
  });

  it("returns the fallback for unrecognised values", () => {
    assert.equal(parseFlag("X", "maybe", true), true);
    assert.equal(parseFlag("X", "maybe", false), false);
    assert.equal(parseFlag("X", "2", true), true);
  });
});

describe("loadConfig", () => {
  it("throws when KUVASZ_API_KEY is missing or blank", () => {
    assert.throws(() => loadConfig({}), /KUVASZ_API_KEY must be provided/);
    assert.throws(() => loadConfig({ KUVASZ_API_KEY: "   " }), /KUVASZ_API_KEY must be provided/);
  });

  it("loads defaults and trims string fields", () => {
    const config = loadConfig({
      KUVASZ_API_KEY: "  secret-key-123456  ",
      KUVASZ_URL: "  http://kuvasz:8080/  ",
      KUVASZ_DOCKER_HOST: "  homelab  ",
      DOCKER_SOCKET: "  /custom/docker.sock  ",
      DEFAULT_GROUP: "  Infra  ",
    });

    assert.equal(config.kuvaszApiKey, "secret-key-123456");
    assert.equal(config.kuvaszUrl, "http://kuvasz:8080/");
    assert.equal(config.kuvaszDockerHost, "homelab");
    assert.equal(config.dockerSocket, "/custom/docker.sock");
    assert.equal(config.defaultGroup, "Infra");
    assert.equal(config.defaultInterval, 60);
    assert.equal(config.defaultIntegrations, undefined);
    assert.equal(config.failureCountThreshold, undefined);
    assert.equal(config.timeoutMs, undefined);
    assert.equal(config.syncIntervalMs, 30_000);
    assert.equal(config.autoDeregister, true);
    assert.deepEqual(config.ignoreGroupPatterns, []);
    assert.equal(config.skipBuildx, true);
    assert.equal(config.skipSablier, true);
    assert.equal(config.skipExitedClean, true);
    assert.equal(config.metricsHistoryEnabled, false);
    assert.equal(config.restartAlertEnabled, true);
    assert.equal(config.eventsEnabled, true);
    assert.equal(config.eventDebounceMs, 2000);
  });

  it("falls back to defaults when trimmed optional strings are blank", () => {
    const config = loadConfig({
      KUVASZ_API_KEY: "secret-key-123456",
      DOCKER_SOCKET: "   ",
      DEFAULT_GROUP: "   ",
      DEFAULT_INTERVAL: "120",
      DEFAULT_INTEGRATIONS: "slack:ops, discord:alerts",
      FAILURE_COUNT_THRESHOLD: "3",
      TIMEOUT_MS: "5000",
      SYNC_INTERVAL: "15",
      AUTO_DEREGISTER: "false",
      IGNORE_GROUPS: "dev-*, staging",
      SKIP_EXITED_CLEAN: "false",
      METRICS_HISTORY_ENABLED: "yes",
      RESTART_ALERT_ENABLED: "0",
      EVENTS_ENABLED: "false",
      EVENT_DEBOUNCE_MS: "500",
    });

    assert.equal(config.dockerSocket, "/var/run/docker.sock");
    assert.equal(config.defaultGroup, "Standalone");
    assert.equal(config.defaultInterval, 120);
    assert.deepEqual(config.defaultIntegrations, ["slack:ops", "discord:alerts"]);
    assert.equal(config.failureCountThreshold, 3);
    assert.equal(config.timeoutMs, 5000);
    assert.equal(config.syncIntervalMs, 15_000);
    assert.equal(config.autoDeregister, false);
    assert.deepEqual(
      config.ignoreGroupPatterns.map((p) => p.source),
      ["^dev-.*$", "^staging$"],
    );
    assert.equal(config.skipExitedClean, false);
    assert.equal(config.metricsHistoryEnabled, true);
    assert.equal(config.restartAlertEnabled, false);
    assert.equal(config.eventsEnabled, false);
    assert.equal(config.eventDebounceMs, 500);
  });

  it("accepts DOCKER_HOST with tcp://, http://, and unix:// endpoints and prefers it over DOCKER_SOCKET", () => {
    const tcpConfig = loadConfig({
      KUVASZ_API_KEY: "secret-key-123456",
      DOCKER_HOST: "  tcp://docker-socket-proxy:2375  ",
      DOCKER_SOCKET: "/var/run/docker.sock",
    });
    assert.equal(tcpConfig.dockerSocket, "tcp://docker-socket-proxy:2375");

    const httpConfig = loadConfig({
      KUVASZ_API_KEY: "secret-key-123456",
      DOCKER_HOST: "http://docker-socket-proxy:2375",
    });
    assert.equal(httpConfig.dockerSocket, "http://docker-socket-proxy:2375");

    const unixConfig = loadConfig({
      KUVASZ_API_KEY: "secret-key-123456",
      DOCKER_HOST: "unix:///var/run/docker.sock",
    });
    assert.equal(unixConfig.dockerSocket, "unix:///var/run/docker.sock");
  });

  it("falls back to DOCKER_SOCKET when DOCKER_HOST is blank and supports URL syntax in DOCKER_SOCKET", () => {
    const config = loadConfig({
      KUVASZ_API_KEY: "secret-key-123456",
      DOCKER_HOST: "   ",
      DOCKER_SOCKET: "tcp://docker-socket-proxy:2375",
    });
    assert.equal(config.dockerSocket, "tcp://docker-socket-proxy:2375");
  });

  it("throws when DOCKER_HOST or DOCKER_SOCKET uses an unsupported or malformed endpoint", () => {
    assert.throws(
      () => loadConfig({ KUVASZ_API_KEY: "secret-key-123456", DOCKER_HOST: "https://docker-socket-proxy:2376" }),
      /Unsupported Docker endpoint scheme/,
    );
    assert.throws(
      () => loadConfig({ KUVASZ_API_KEY: "secret-key-123456", DOCKER_SOCKET: "unix://var/run/docker.sock" }),
      /Invalid unix:\/\/ Docker endpoint/,
    );
  });

  it("validates KUVASZ_URL scheme and syntax", () => {
    const httpsConfig = loadConfig({
      KUVASZ_API_KEY: "secret-key-123456",
      KUVASZ_URL: "https://kuvasz.example.com",
    });
    assert.equal(httpsConfig.kuvaszUrl, "https://kuvasz.example.com");

    assert.throws(() => loadConfig({ KUVASZ_API_KEY: "secret-key-123456", KUVASZ_URL: "not a url" }), /Invalid KUVASZ_URL/);
    assert.throws(() => loadConfig({ KUVASZ_API_KEY: "secret-key-123456", KUVASZ_URL: "kuvasz:8080" }), /Unsupported KUVASZ_URL scheme/);
    assert.throws(
      () => loadConfig({ KUVASZ_API_KEY: "secret-key-123456", KUVASZ_URL: "ftp://kuvasz:8080" }),
      /Unsupported KUVASZ_URL scheme/,
    );
  });
});
