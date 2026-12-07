# D-13: unlimited cycles for genuine linear joint checks

Implement only ACCEPT-01 joint checks on baseline 2a2f025. Preserve ordinary behavior, graph/strict held bounds, safe integer identities, historical attempts and all unknown/interrupted/revocation/replay guards.

1. Recognize cycle policy separately from ordinary status wording. Validated version-1 joint checks (trusted checks + external report, selection and joint generation) have no fixed cycle limit.
2. Apply policy after persisted joint validation in loader and in linear retry, leaving graph code unchanged.
3. Reuse an independent UI cycle-policy helper for operation admission, retry hints and both cycle labels; do not broaden isOrdinaryRun.
4. Synthetic file-backed actual-Git joint fixture retries a known failed sixth attempt into seventh, reloads it and proves historical evidence/new IDs; unknown issued seventh still cannot replay. UI tests retain graph cap and joint status semantics.
5. Run scoped tests/types/lint/format/diff, then code commit and external evidence. No actual models/native/setup/UI, no source changes in Root worktree.
