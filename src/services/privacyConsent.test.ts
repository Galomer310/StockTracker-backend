import { describe, expect, it } from "vitest";
import { validatePrivacyVersion } from "./privacyConsent";

describe("validatePrivacyVersion", () => {
  it("accepts a dated version", () => {
    expect(validatePrivacyVersion("2026-11-26")).toBeNull();
    expect(validatePrivacyVersion("2026-11-26b")).toBeNull();
  });

  it("refuses a missing or malformed version", () => {
    for (const bad of [undefined, null, "", true, 1, "yes", "2026-11-26 ", "2026-11-26bb", "<script>"]) {
      expect(validatePrivacyVersion(bad)).toEqual({
        error: "You must accept the privacy statement",
        code: "PRIVACY_NOT_ACCEPTED",
      });
    }
  });
});
