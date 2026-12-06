import type { JobAnalysisHistory } from '../../../../../../core/src/model/job-search-analysis.js';
import type { JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import { sameRef } from './draft';

export function analysisInputLabel(entry: JobAnalysisHistory, view: JobWorkspaceView): string {
  const command = entry.command;
  if (command.kind === 'proposeSource') return `${command.url} · ${command.operations.join(', ')}`;
  const profile = view.profiles.find((item) => sameRef(item, command.profile));
  const parts = [`${profile?.name ?? command.profile.id} · профиль v${command.profile.version}`];
  if (command.kind === 'interpretProfile') return `${parts[0]} · разбор заметок`;
  parts.push(`вакансия ${command.vacancy.sourceId}/${command.vacancy.accountId}/${command.vacancy.id} · v${command.vacancy.version}`);
  if (command.kind === 'adaptResume') {
    const resume = view.documents.find((item) => sameRef(item, command.resume));
    parts.push(`${resume?.title ?? command.resume.id} · резюме v${command.resume.version}`);
    parts.push(
      command.facts
        .map((reference) => `${view.facts.find((fact) => sameRef(fact, reference))?.title ?? reference.id} v${reference.version}`)
        .join('; ') || 'без дополнительных фактов',
    );
  }
  parts.push(command.includeNotes ? 'с заметками' : 'без заметок');
  return parts.join(' · ');
}
