# ACCEPT-11 renderer entry correction

Shared SOURCE R1 on `ae4e925` found that Vite resolved the three new runtime exports through the server package entry, despite TypeScript using `core/src/types.ts`. The renderer now has the same browser-safe alias. Main retains its server entry; no executor or permission changes are included.

`D:/codex-evidence/accept11-shared-r2-author/renderer-config-mini.mjs` loads the actual `electron.vite.config.ts` and uses its renderer aliases for an in-memory Vite library probe. All three exports are present; the 9,439-byte result contains neither `__vite-browser-external` nor `createHash`. `write:false`; this is not the complete app build or GUI acceptance. The independent R1 probe and other seven findings remain preserved for the combined R2 recheck.
