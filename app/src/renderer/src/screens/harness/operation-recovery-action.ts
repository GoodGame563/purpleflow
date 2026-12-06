import type { AdapterOperationRow, ProgramAdaptersApi } from '@purpleflow/core';

/** A failed action may already have saved an unknown outcome. Reload before surfacing its error. */
export async function runOperationAction(
  api: Pick<ProgramAdaptersApi, 'actProgramAdapter'>,
  projectPath: string,
  row: AdapterOperationRow,
  action: Parameters<ProgramAdaptersApi['actProgramAdapter']>[3],
  refresh: () => Promise<void>,
): Promise<void> {
  let failed = false;
  let actionError: unknown;
  try {
    await api.actProgramAdapter(projectPath, row.key, row.seq, action);
  } catch (error) {
    failed = true;
    actionError = error;
  }
  try {
    await refresh();
  } catch (error) {
    if (!failed) throw error;
  }
  if (failed) throw actionError;
}
