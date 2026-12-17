import assert from "node:assert/strict";
import { test } from "node:test";
import { readMacPermissions, macPrivacyUrl } from "../src/main/macPermissions.ts";

const prefs = (screen, accessibility) => ({
  getMediaAccessStatus: (kind) => kind === "screen" ? screen : "unknown",
  isTrustedAccessibilityClient: (prompt) => prompt === false ? accessibility : undefined,
});

test("screen capture, accessibility and input posting are independent, fresh, non-prompting checks", async () => {
  const api = prefs("granted", false);
  assert.deepEqual(await readMacPermissions(api, async () => "false\n"), {
    screen: "granted", accessibility: "denied", postEvent: "denied",
  });
  api.isTrustedAccessibilityClient = (prompt) => prompt === false;
  assert.deepEqual(await readMacPermissions(api, async () => "false"), {
    screen: "granted", accessibility: "granted", postEvent: "denied",
  });
  assert.deepEqual(await readMacPermissions(api, async () => "true\n"), {
    screen: "granted", accessibility: "granted", postEvent: "granted",
  });
});

test("exceptions, missing APIs and unexpected truthy results never grant Mac access", async () => {
  const error = () => { throw new Error("probe unavailable"); };
  const unknown = { screen: "unknown", accessibility: "unknown", postEvent: "unknown" };
  assert.deepEqual(await readMacPermissions({ getMediaAccessStatus: error, isTrustedAccessibilityClient: error }, error), unknown);
  assert.deepEqual(await readMacPermissions({}, async () => "true\nwarning"), unknown);
  assert.deepEqual(await readMacPermissions(prefs("yes", "false"), async () => "1"), unknown);
  for (const screen of ["restricted", "denied", "not-determined"]) {
    assert.deepEqual(await readMacPermissions(prefs(screen, true), async () => { throw new Error("timeout"); }), {
      screen, accessibility: "granted", postEvent: "unknown",
    });
  }
});

test("privacy links allow only the two fixed macOS panes", () => {
  assert.match(macPrivacyUrl("screen"), /\?Privacy_ScreenCapture$/);
  assert.match(macPrivacyUrl("accessibility"), /\?Privacy_Accessibility$/);
  for (const value of ["https://example.org", "screen&foo", "toString", "__proto__", null]) {
    assert.throws(() => macPrivacyUrl(value));
  }
});
