# H6 recovery control adapter, QA fixture v1.0.1

This version fixes the H6 fixture's preflight reply. The existing H6 transport requires `runtime`, `config`, and `connection` in `checked`; this adapter adds `connection` only after confirming the exact local destination and the same physical endpoint scope used by v1.0.0. No `connectionId` is added to the adapter wire.

`endpoint.cjs` is byte-for-byte copied from the frozen v1.0.0 fixture. `adapter.json` changes only the package version to 1.0.1. The source conformance test uses the frozen 45ccc transport and a sandbox endpoint under `D:/CodexAcceptance/h6-recovery-ba43c6d/endpoints/smoke/`. It runs preflight only. Its temporary `process.platform='linux'` scope exercises protocol validation with an ordinary Node child, not Windows Job Object ownership, native admission, GUI, or product acceptance; the platform descriptor is restored in `finally`.

Run from the assigned worktree with Node 22:

```powershell
& 'C:\Users\radio\.codex\tools\node-v22.23.5-win-x64\node.exe' 'core\node_modules\tsx\dist\cli.mjs' --test 'examples\adapters\h6-recovery-control\conformance.test.ts'
```

The test reads the frozen old package without modifying it, asserts its preflight is rejected as `SCHEMA`, then asserts v1.0.1 returns a transport-validated `ready`. Both calls use separate temporary endpoint/profile directories. It asserts one preflight call per endpoint and no execute, status, or accepted-effect records.
