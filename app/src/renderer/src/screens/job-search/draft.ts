import type { JobDocumentInput, JobDocumentSection, JobVersionRef } from '../../../../../../core/src/model/job-search.js';
import type { JobAnalysisHistory } from '../../../../../../core/src/model/job-search-analysis.js';

export function latest<T extends JobVersionRef>(items: readonly T[]): T[] {
  const result = new Map<string, T>();
  for (const item of items) if (!result.has(item.id) || result.get(item.id)!.version < item.version) result.set(item.id, item);
  return [...result.values()];
}
export const sameRef = (a: JobVersionRef, b: JobVersionRef): boolean => a.id === b.id && a.version === b.version;
export const refKey = (value: JobVersionRef): string => JSON.stringify([value.id, value.version]);
export function ownerTextProvenance(section: Pick<JobDocumentSection, 'confirmedByOwner'>): string {
  return section.confirmedByOwner
    ? 'Текст подтверждён владельцем без ссылок на базу опыта'
    : 'Текст не подтверждён; ссылки на базу опыта не выбраны';
}
export const blankDocument = (): JobDocumentInput => ({
  title: '',
  kind: 'base-resume',
  source: 'owner',
  base: null,
  profile: null,
  vacancy: null,
  platform: '',
  sections: [{ heading: 'О себе', text: '', facts: [], confirmedByOwner: false }],
});
export function documentFromAnalysis(entry: JobAnalysisHistory, baseTitle: string): JobDocumentInput {
  const command = entry.command;
  if (command.kind !== 'adaptResume' || !entry.result.output.sections.length) throw new Error('В этом результате нет предложения резюме');
  return {
    ...blankDocument(),
    title: `${baseTitle} — вариант`,
    kind: 'resume-variant',
    source: 'model',
    analysisKey: entry.result.key,
    base: command.resume,
    profile: command.profile,
    vacancy: command.vacancy,
    sections: entry.result.output.sections.map((section) => ({
      heading: section.heading,
      text: section.text,
      facts: section.facts.map(({ id, version }) => ({ id, version })),
      confirmedByOwner: false,
    })),
  };
}

/** Local plain text / Markdown import. It produces an editable draft, never verified facts. */
export function importDocument(text: string, title: string): JobDocumentInput {
  if (!text.trim() || text.length > 100_000) throw new Error('Выберите непустой текстовый файл до 100 000 символов');
  const sections: JobDocumentInput['sections'] = [];
  let heading = 'Импортированный текст';
  let lines: string[] = [];
  const flush = () => {
    if (lines.join('\n').trim()) sections.push({ heading, text: lines.join('\n').trim(), facts: [], confirmedByOwner: false });
    lines = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (match) {
      flush();
      heading = match[1];
    } else lines.push(line);
  }
  flush();
  if (!sections.length) throw new Error('В файле нет текста резюме');
  return { ...blankDocument(), title, source: 'import', sections };
}
