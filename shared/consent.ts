/**
 * Consent at login (PURCHASE-FLOW.md v2). The version string identifies the exact wording of the
 * consent text a family agreed to on the login screen; it is stored with the consent time on the
 * family. Changing the wording in src/legal/consentText.ts REQUIRES bumping this value, so a
 * record always says which text was agreed to. The backend only accepts a request that carries
 * the CURRENT version.
 *
 * WO-C10 (Architect, 2 Dec 2026): domo-ai.com expired, so the contact address in
 * CONSENT_CONTACT_EMAIL (src/legal/consentText.ts, sourced from COMPANY.email) changed from
 * info@domo-ai.com to info@beyondculture.ai — the only change from v3. Addendum, same naming
 * pattern as v2 -> v2b.
 */
export const CONSENT_TEXT_VERSION = 'v3b-2026-12-02';
