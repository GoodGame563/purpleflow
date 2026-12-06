# ACCEPT-05: scoped protected secret binding source

This is the bounded main-only integration authorized by `D:/codex-evidence/accept05-secret-binding-contract.md`, SHA-256 `DC47CAD3F9AFC046AAD96907006087907EEC532C2D736F02ECE089728A421D6F`. It builds on the independently reviewed bounded source `6b0f354`; the reviewed initial job workspace through `3979719` was merged separately as `363686f`. No job-search phase-two WIP is included. This report does not change acceptance statuses or claim GUI/live readiness.

## Implemented boundary

- `app/src/main/adapter-secret-bindings.ts` uses injected Electron safeStorage to store immutable, random-ID ciphertext files. The encrypted payload pins profile/project, connection/revision/account/destination, secret name, methods, reference ID and generation. No plaintext or plaintext fingerprint is stored alongside it. Unavailable/unprotected encryption, wrong scope/method/generation, corrupt ciphertext and I/O failures use safe diagnostic codes; decryption never falls back to an empty value.
- Owner save/replace/revoke/list use the existing main-frame sender check. Main obtains a core-validated scope, encrypts a new blob, then CAS-publishes its reference through the existing connection store. A stale publication cannot overwrite a newer pointer; cleanup occurs after publication/revocation. Failure can leave only an unreachable encrypted blob. Renderer results contain presence/method flags and the connection epoch, never decrypted values or reference IDs.
- Utility-to-main resolution has its own private message kind and monotonically increasing request ID, bound to the current utility process. Replies are consumed once; pending requests reject on shutdown or timeout. The owner coordinator method and resolution endpoint are absent from CoreApi/CORE_METHODS. Private messages are not forwarded as renderer events.
- Only names declared for the selected operation/method are resolved. An empty method list makes no resolution request. The existing transport supplies values through stdin. Synchronous final authorization rechecks trust, rights and current connection/reference epochs after asynchronous resolution and before dispatch. Secret echo remains rejected by the existing transport.
- The GUI form uses an uncontrolled, temporary password input. It clears on submission, cancellation, replacement of scope and unmount. Stored values are never populated into it. Configuration/editor state, settings, model inputs and operation history contain no secret values. Form source/type checks are complete; product GUI interaction remains unqualified.

## Evidence

| Check | Result and retained evidence |
| --- | --- |
| Existing adapter policy/journal plus new secret integration | 46/46 PASS in `D:/CodexTemp/accept05-secret-scoped-core.log`, SHA-256 `12A19CFE767BCE907B88852C8C2F6A87FED43AEAC109AA1D8BD1914E0050C274`. Includes CAS/stale/foreign scope/method/generation, exact execute-only delivery through a real local Node package, no value during preflight, revoke after resolution with zero execute, echo rejection and a scan of all files in the synthetic core profile. |
| Main store and private host lifecycle | 6/6 PASS in `D:/CodexTemp/accept05-secret-scoped-main-final.log`, SHA-256 `A6BD395047D57280C53F9B54BCA0BA587B8D29C02639A4F33C11A372D1D3F2F0`. Includes encrypted restart/replace/remove, damaged crypto/scope swaps, unsupported backend, one-use private replies, safe error forwarding and rejection of the owner method through renderer CoreApi. Crypto-provider unit tests use AES fixtures; they are distinct from the real OS backend check below. |
| Actual Windows Electron safeStorage | PASS in `D:/codex-evidence/accept05-secret-dpapi-final/report.json`, SHA-256 `3BFAC4DD6E23FB0A00EA5AA4FD8EE3DC2D8786A7D297471BCCC77130A4A6F959`. Electron 44.5.1, three separate processes on the same synthetic profile: save, normal quit, reopen/replace, normal quit, reopen/revoke. Values are generated inside Electron main, never passed in argv/environment or returned to the parent. The owned ciphertext files contain no plaintext marker. Chromium system caches are outside this module's scan. |
| Exact real-backend source | Main-store SHA-256 `B9281F0B8B7C89FBD509869F887B1DA61237F0F117FE0180D523D332B255C0C5`; qualification script SHA-256 `A8D0E5A0CF9E0EDE4FB5A6634449CCE041457ACC4BEFCEC005086A42C90FF6B4`. Both match the executed report. |
| Static checks | Core test, app main, app web and app test TypeScript configurations passed; scoped ESLint/Prettier and diff checks passed. The recursive Json input newly present in workflow DTOs exceeded Playwright's argument type expansion; `dbc3bfa` separately serializes those existing E2E boundary arguments as JSON without changing their runtime workflow contents. |

No full product check/build was repeated. No live provider, mail, job application or model request was performed. Native package checks use the existing Windows owner and isolated temporary profiles on D:.

## Limits and negative evidence

The first qualification helper used unavailable stdin input and later attempted to scan Chromium's actively locked `cache.db`; those helper failures remain in `D:/codex-evidence/accept05-secret-dpapi-proof*`. The actual backend check was changed to generate values in main and to scan only its owned ciphertext store.

A **new profile followed immediately by `app.exit(0)` after first encryption** produced `ADAPTER_SECRET_CORRUPT` on the next launch (`accept05-secret-dpapi-proof9`). A normal `app.quit()` persisted the backend state and passed across restarts (`proof10` and `-final`). Crash-safe first-profile encryption persistence is therefore **not proven**. No undocumented Chromium flush, alternate cryptography or new runtime was added. A damaged/unavailable value blocks the operation and asks the owner to bind it again; it is never replaced with an empty value or sent without a secret.

This is backend/source evidence, not the complete GUI → main → utility → real adapter acceptance on a compiled product. Security/permission clicks are not delegated to Terra as a workaround for its skill restrictions. Independent source review, combined candidate checks, the remaining permitted GUI checks and separate final audit remain required. Live account setup and real sends are not authorized by these synthetic checks.

## Secret source review R1 corrections

Review of `ee26b8e` found three issues, corrected in the following bounded change:

- Selecting a configured secret now copies its saved method scope rather than all allowed methods. New bindings start with no implicit method grants; the owner selects the visible checkboxes. A successful save updates the selected methods from the authoritative response.
- Connection resolution distinguishes execute readiness (preflight and execute bindings) from read-only status requirements. Both initial reconciliation and final native admission check only the status binding for status requests. Revoking the send credential therefore blocks another send while preserving a valid status lookup.
- First-load failures display a safe error and a retry button, including when there was no previous view. Retry invalidates stale requests and reloads at the same connection epoch. Loading and scope changes clear the temporary selection and password field.

Focused core checks: 5/5 PASS, including a real local pending write followed by send-key revocation, rejection of execute readiness and successful status-only reconciliation with its separate read key. Evidence: `D:/CodexTemp/accept05-secret-r1-final-core.log`, SHA-256 `5A596F74AD95CA4A991BC445AC65F83BD869A77708A6B868D7EE90E0E939340D`. The fixture closes and reopens the existing service and journal before the explicit status lookup; it sends no external request.

Renderer scope-selection and server-rendered loading/error/retry checks: 2/2 PASS in `D:/CodexTemp/accept05-secret-r1-final-ui.log`, SHA-256 `9A6FC05B4ADBC12438541515415EDD27A2D17BED30F195D21229A3FC352F1388`. These are source/component checks, not interactive GUI acceptance. Core test, app web and app test TypeScript configurations, scoped ESLint/Prettier and diff checks pass. An earlier test run exposed fixture setup errors (missing journal authorization and a lazily absent retry bucket); those were corrected before the final focused run.

The main ciphertext store and qualification script retain the exact hashes above, so the real DPAPI proof was not repeated. The hard-exit limitation and all pending GUI/live/audit qualifications remain unchanged.
