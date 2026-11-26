/* ===========================================================================
   Consent to the privacy statement, given at registration.
   ---------------------------------------------------------------------------
   The registration form sends `privacy_version`: the date-stamped version of
   the statement the player ticked (PRIVACY_VERSION in the frontend's
   src/legal/site.ts). It is stored on the user with the time, so it is known
   which text each player accepted. No version means no consent: the account
   is not created.

   Accounts created before this existed have NULL in both columns; whether
   to ask them to accept is a product decision, not handled here.
   =========================================================================== */

export type ConsentProblem = { error: string; code: "PRIVACY_NOT_ACCEPTED" };

// A date such as 2026-11-26, optionally with a short suffix (2026-11-26b) for
// a second change on the same day.
const VERSION = /^\d{4}-\d{2}-\d{2}[a-z]?$/;

export const validatePrivacyVersion = (value: unknown): ConsentProblem | null =>
  typeof value === "string" && VERSION.test(value)
    ? null
    : { error: "You must accept the privacy statement", code: "PRIVACY_NOT_ACCEPTED" };
