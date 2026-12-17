import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFlag, parseIgnoreList, parseIntervalSec } from "../src/config.js";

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
