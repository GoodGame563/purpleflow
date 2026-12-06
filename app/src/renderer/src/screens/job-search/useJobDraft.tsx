import { useEffect, useRef, useState, type SetStateAction } from 'react';
import { Button } from '../../components/ui';

export interface DraftConflict {
  field: string;
  base: unknown;
  mine: unknown;
  current: unknown;
}
export function mergeJobDraft<T extends object>(base: T, mine: T, current: T): { merged: T; conflicts: DraftConflict[] } {
  const merged = { ...current };
  const conflicts: DraftConflict[] = [];
  const keys = new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(current)] as (keyof T)[]);
  for (const field of keys) {
    if (JSON.stringify(mine[field]) === JSON.stringify(base[field])) continue;
    merged[field] = mine[field];
    if (JSON.stringify(current[field]) !== JSON.stringify(base[field]) && JSON.stringify(current[field]) !== JSON.stringify(mine[field])) {
      conflicts.push({ field: String(field), base: base[field], mine: mine[field], current: current[field] });
    }
  }
  // Confirmation belongs to the exact fact payload the owner saw, not to an independently merged boolean.
  const mergedRecord = merged as Record<string, unknown>;
  const mineRecord = mine as Record<string, unknown>;
  const currentRecord = current as Record<string, unknown>;
  if (mergedRecord.confirmed === true) {
    const payload = (record: Record<string, unknown>) =>
      Object.keys(record)
        .filter((key) => key !== 'confirmed')
        .sort()
        .map((key) => [key, record[key]]);
    const mergedPayload = JSON.stringify(payload(mergedRecord));
    const mineConfirmedThisPayload = mineRecord.confirmed === true && JSON.stringify(payload(mineRecord)) === mergedPayload;
    const currentConfirmedThisPayload = currentRecord.confirmed === true && JSON.stringify(payload(currentRecord)) === mergedPayload;
    if (!mineConfirmedThisPayload && !currentConfirmedThisPayload) mergedRecord.confirmed = false;
  }
  return { merged, conflicts };
}
export function isJobDraftDirty<T extends object>(draft: T, basis: T): boolean {
  return JSON.stringify(draft) !== JSON.stringify(basis);
}
export function editableJobRecord<T extends { version: number; createdAt: string }>(record: T): Omit<T, 'version' | 'createdAt'> {
  const { version: _version, createdAt: _createdAt, ...input } = record;
  return input;
}
/** Load the exact proposal once per explicit handoff, through the current editor's dirty guard. */
export function useJobProposal(id: string | undefined, request: number | undefined, open: (id: string) => void): void {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    if (id) latest.current(id);
  }, [id, request]);
}
/** A tab stays mounted. Selecting another record explicitly asks before replacing dirty fields. */
export function useJobDraft<T extends object>(initial: () => T) {
  const [draft, setValue] = useState(initial);
  const [basis, setBasis] = useState(draft);
  const [conflict, setConflict] = useState<{ current: T; merged: T; conflicts: DraftConflict[] } | null>(null);
  const setDraft = (value: SetStateAction<T>) => {
    setValue(value);
    setConflict(null);
  };
  const markSaved = (value: T) => {
    setValue(value);
    setBasis(value);
    setConflict(null);
  };
  const chooseDraft = (value: T, unsaved = false, existingBasis?: T) => {
    if (
      isJobDraftDirty(draft, basis) &&
      !window.confirm('В этом редакторе есть несохранённые изменения. Отбросить их и открыть выбранную запись?')
    )
      return false;
    if (unsaved) {
      setValue(value);
      setBasis(existingBasis ?? initial());
      setConflict(null);
    } else markSaved(value);
    return true;
  };
  const prepare = (current: T): T | null => {
    const result = mergeJobDraft(basis, draft, current);
    if (result.conflicts.length) {
      setConflict({ current, ...result });
      return null;
    }
    return result.merged;
  };
  return {
    draft,
    basis,
    setDraft,
    chooseDraft,
    markSaved,
    prepare,
    conflict,
    keepMine: () => {
      if (conflict) {
        setBasis(conflict.current);
        setValue(conflict.merged);
        setConflict(null);
      }
    },
    useCurrent: () => {
      if (conflict) markSaved(conflict.current);
    },
  };
}
const labels: Record<string, string> = {
  name: 'Название',
  title: 'Заголовок',
  notes: 'Заметки',
  constraints: 'Ограничения',
  preferences: 'Предпочтения',
  directions: 'Направления',
  text: 'Текст',
  source: 'Источник',
  confirmed: 'Подтверждение',
  sections: 'Разделы',
  fields: 'Поля площадки',
};
const format = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
export function JobDraftConflicts({
  state,
}: {
  state: { conflict: { conflicts: DraftConflict[] } | null; useCurrent(): void; keepMine(): void };
}) {
  if (!state.conflict) return null;
  return (
    <section className="job-alert" role="alert">
      <h3>Эти поля изменились в другой версии</h3>
      <p>Сравните изменения перед сохранением. Остальные актуальные поля сохраняются.</p>
      {state.conflict.conflicts.map((item) => (
        <details key={item.field} open>
          <summary>{labels[item.field] ?? item.field}</summary>
          <div className="job-two-fields">
            <div>
              Актуальное значение<pre>{format(item.current)}</pre>
            </div>
            <div>
              Мой вариант<pre>{format(item.mine)}</pre>
            </div>
          </div>
        </details>
      ))}
      <div className="job-actions">
        <Button type="button" onClick={state.useCurrent}>
          Открыть актуальную запись
        </Button>
        <Button type="button" onClick={state.keepMine}>
          Применить мои поля к актуальной версии
        </Button>
      </div>
      <p>После выбора проверьте форму и нажмите «Сохранить».</p>
    </section>
  );
}
