# Job page release: SOURCE R1 corrections

Bounded fix branch `codex/accept09-job-release-r2` starts exactly at `12639147d87c3cb462b4ec233ca32ada56419deb`. Later application/HH merges, first-page input delta and Task6 are preserved separately on `codex/accept05-sol`; no such changes enter this candidate. SOURCE R1 report: `D:/codex-evidence/accept09-native-job-source-1263914/source-review.md`, SHA256 `C7B56C12BC5D1263A2A1857CEF87D12EFBEB5C377F9D924B62830CCA140B9823`.

The final handler rechecks the existing Stop marker after the awaited Git revision and before any first publication. A deliberately stopped current page follows the existing proved/verified Native + quiescent 05 journal release; it cannot publish or become a generic storage fault. Stop is also the displayed reason when an issued page was deliberately cancelled. Event-persistence failure, project drift and unverified stop keep their existing failure priority.

The collector's existing response normalization is reused before persisting a completion candidate, including its closed item fields, queue schema and permitted-reference check. Expected data/schema rejection has a distinct `JobSourceResponseError`. Trusted policy validation runs outside that boundary; thrown reference-authority and journal/write failures remain their original errors. There is no catch by message text, second whitelist or blanket downgrade of SQLite/integrity errors. The source author approved the small extraction in the previously reviewed collector file.

Validation uses copies of the independent R1 probes with imports redirected to this fix branch; the originals remain unchanged. Evidence directory: `D:/codex-evidence/accept09-native-job-r2-author`.

- `race.json`: real successful page1 execute, Stop while final handler awaits Git; receipts 0 → 0, vacancy 0, proved/verified Native outcome, exact stopped release, unknown false, active claim cleared, close OK. SHA256 `B393D31A562A2683F0537C278C94297FFE5B64D50C786CB4725605C5844B74BC`.
- `incompatible.json`: per-manifest valid `workMode` is rejected by canonical 09 validation before completion publication; 0 receipts/vacancies, `PAGE_RESPONSE_INVALID`, exact release, unknown false, claim cleared, close OK. SHA256 `85F76F022466136025C97F40A0BD8E59E0A2E89E8CAE0212028DB009DF526F31`.
- `issued.json`: actual page2 execute cancellation preserves committed page1/vacancy/cursor, shows Stop rather than invalid response, verifies both Native stops, releases current page and closes. SHA256 `CCC285BD6C4B58CC4678F73F2520B61D9B2C63F73B6C24F90EDD16D764FD20F6`.
- Pure negative controls 2/2: unknown response fields/nonempty terminal use the typed data error; invalid trusted policy, thrown reference authority and a writer integrity error remain distinct, with no validation write/read effect. `classification.log` SHA256 `E879B6ACF16E18A106F1527A00D93FCF9B48EB28FB7687B42A71BA092F6B3363`.
- Existing collector/completed-proof and job release regressions 25/25 PASS: `D:/CodexTemp/accept09-job-release-r2-collector-final.log`, SHA256 `EBB89BE90C7579E848263B0A97F8668434E81753F7E603C5C3CB5A9004F5CB93`. The first run's four FAIL were old diagnostic-message assertions; typed errors now retain those existing safe validator messages. No assertions were weakened.
- Core test TypeScript, scoped ESLint/Prettier and diff-check PASS. No full build or external network/model operation was run.

This is a candidate for independent R2 source recheck, not acceptance of the whole job scenario or GUI.

Independent R2 source PASS on e9bc107: D:/codex-evidence/accept09-native-job-source-e9bc107/source-review.md, SHA256 87AB8B8233C2260BBC6C7E0A9DE07528A1E7FC54E5C481A91D7793B8FCB458FC. The remaining P3 wording is corrected separately: ordinary reads without pageImport say “stopped before completion”; only page imports mention publication. No admission, release or integrity classification changes in this wording delta. Scoped ESLint/Prettier and diff-check PASS.
