# ACCEPT-09: formal filter R2 — hide the rejected selection

07.12.2026. Author checks PASS; independent R2 SOURCE pending. No whole-09, live-provider or visual acceptance is claimed. Acceptance counters are unchanged.

Original code freeze `0ac86d04e370406f22e09ed513ab56b7f38734dd` and docs `7c9889dc74445407b1c32a7af2aab6de2fae18af` remain in history. R2 code freeze: `4118a73f86c7f19842e0c539903884aefdf3de72`, branch `codex/accept09-filter-ui`, same existing D: checkout.

## Finding and correction

R1 SOURCE requested one P2 change: after selecting a rejected vacancy with “Показать отсеянные” enabled, disabling that checkbox removed the row but left its full detail open. Source report: `D:/codex-evidence/accept09-filter-source-0ac86d0/source-review.md`, SHA256 `7CCF31D9C9781BDB94A34C3B1A6DB7419DE64FD05512429373D7C460AF295AE9`.

The checkbox handler now clears only a selected rejected vacancy when disabling visibility. Its detail returns to the neutral invitation to choose a vacancy, without claiming the retained version disappeared. Re-enabling visibility does not reopen that cleared selection. Selected pass/unknown cards and unsaved profile-editor fields remain intact. Only `FilterPanel.tsx` and its real-screen React regression changed; the pure filter, backend, shared interfaces and existing profile editor did not change.

## Evidence

The independent original `hide-selected.cjs` was copied byte-for-byte, SHA256 `AC9AA68399457ADF67FF994FF1C51BB9FDECF8BB47B2053ACCAD67435B5B60FB`. It runs the real screen control in memory and inserts its assertion before the original `// Real ProfileEditor draft` anchor, which remains unchanged.

- RED on docs endpoint `7c9889d`: exit 1, two visible rows, `showRejected=false`, detail still included `Текст b/v1/owner`.
- GREEN on the R2 implementation: exit 0, two visible rows, `showRejected=false`, detail is `Выберите вакансию, чтобы увидеть сохранённую версию и причины отбора.`
- The committed actual ReactDOM regression additionally covers selected reject clearing/no resurrection, pass and unknown selection retention across visibility toggles, no false unavailable-version notice, and preservation of dirty structured constraint, notes and preferences in the real profile editor.
- Full existing real-screen control plus the new cases: PASS, 10 explicit workspace reads, zero mutation/model commands. Browser bundle remains part of that control. This XML-DOM test does not claim layout or Electron acceptance.
- Renderer and renderer-test TypeScript, scoped ESLint/Prettier and diff-check: exit 0. Unchanged 11 core tests and prior independent browser-bundle evidence are reused rather than rerun.

Author RED/GREEN and check logs: `D:/codex-evidence/accept09-sol-filter-r2/`. Reproduce the unchanged independent probe:

```powershell
& 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe' 'D:/codex-evidence/accept09-sol-filter-r2/hide-selected.cjs' 'D:/CodexWorktrees/accept04-astra-source-b347a63'
```

No model/native/GUI session, external service, install, new worktree or shared dependency write was used. Root coordinates the narrow independent R2 SOURCE verdict.
