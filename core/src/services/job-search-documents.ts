import type {
  JobDocument,
  JobDocumentPreview,
  JobExport,
  JobExportTemplate,
  JobVersionRef,
  JobWorkspaceData,
} from '../model/job-search.js';
import { createHash } from 'node:crypto';
import { canonical } from '../adapters/schema.js';
import type { Json } from '../model/adapters.js';
import type { JobApplicationMaterial } from '../model/job-search-applications.js';

export const hashJobValue = (value: unknown): string =>
  createHash('sha256')
    .update(canonical(value as Json))
    .digest('hex');
export function jobDocumentHash(document: JobDocument): string {
  return hashJobValue({
    ...documentHashContent(document),
    source: document.source,
    analysisKey: document.analysisKey ?? null,
    createdAt: document.createdAt,
  });
}
/** Schema5 compatibility only: validates the original hash before copy migration. */
export function legacyJobDocumentHash(document: JobDocument): string {
  return hashJobValue(documentHashContent(document));
}
function documentHashContent(document: JobDocument) {
  return {
    id: document.id,
    version: document.version,
    kind: document.kind,
    title: document.title,
    base: document.base,
    profile: document.profile,
    vacancy: document.vacancy,
    platform: document.platform,
    sections: document.sections,
  };
}
/** Reuses the owner export projection. A platform mapping never forwards excluded source sections. */
export function applicationMaterial(
  data: JobWorkspaceData,
  reference: JobVersionRef,
  templateRef: JobVersionRef | null,
): JobApplicationMaterial {
  const document = resolveJobVersion(data.documents, reference);
  const template = templateRef ? resolveJobVersion(data.templates, templateRef) : null;
  const exported = exportJobDocument(data, document, template ? 'json' : 'markdown', template);
  const representation: JobApplicationMaterial['representation'] = template
    ? { format: 'fields', fields: (JSON.parse(exported.text) as { fields: Record<string, string> }).fields }
    : { format: 'markdown', text: exported.text };
  return { reference: { id: document.id, version: document.version }, documentHash: jobDocumentHash(document), representation };
}

export function resolveJobVersion<T extends JobVersionRef>(items: T[], reference: JobVersionRef): T {
  const found = items.find((item) => item.id === reference.id && item.version === reference.version);
  if (!found) throw new Error('Сохранённая версия не найдена в этом проекте');
  return found;
}
export function previewJobDocument(data: JobWorkspaceData, document: JobDocument): JobDocumentPreview {
  const issues: string[] = [];
  const outdatedFacts: JobVersionRef[] = [];
  document.sections.forEach((section) => {
    // A cited fact supports provenance, not arbitrary new claims. The owner confirms the final wording.
    if (!section.confirmedByOwner) issues.push(`Подтвердите текст раздела «${section.heading}»`);
    for (const reference of section.facts) {
      const fact = resolveJobVersion(data.facts, reference);
      if (!fact.confirmed) issues.push(`Подтвердите факт «${fact.title}» версии ${fact.version}`);
      if (data.facts.some((item) => item.id === fact.id && item.version > fact.version)) outdatedFacts.push(reference);
    }
  });
  const base = document.base ? resolveJobVersion(data.documents, document.base) : null;
  const originals = base?.sections ?? [];
  const originalText = originals.map((section) => JSON.stringify(section));
  const currentText = document.sections.map((section) => JSON.stringify(section));
  const byContent = new Map<string, number[]>();
  const byHeading = new Map<string, number[]>();
  originals.forEach((section, index) => {
    const sameContent = byContent.get(originalText[index]);
    if (sameContent) sameContent.push(index);
    else byContent.set(originalText[index], [index]);
    const sameHeading = byHeading.get(section.heading);
    if (sameHeading) sameHeading.push(index);
    else byHeading.set(section.heading, [index]);
  });
  const matched = new Set<number>();
  const associations = new Map<number, number>();
  // Match unchanged duplicates first, before an ordinal/heading fallback can consume their identity.
  document.sections.forEach((_, index) => {
    const candidates = byContent.get(currentText[index]);
    const found = originalText[index] === currentText[index] && !matched.has(index) ? index : candidates?.find((i) => !matched.has(i));
    if (found !== undefined) {
      matched.add(found);
      associations.set(index, found);
    }
  });
  document.sections.forEach((section, index) => {
    if (associations.has(index)) return;
    const found =
      originals[index]?.heading === section.heading && !matched.has(index)
        ? index
        : byHeading.get(section.heading)?.find((i) => !matched.has(i));
    if (found !== undefined) {
      matched.add(found);
      associations.set(index, found);
    }
  });
  const changedSections = document.sections.flatMap((_, index) => {
    const from = associations.get(index);
    return from === index && originalText[from] === currentText[index] ? [] : [index];
  });
  const removedSections = originals.flatMap((section, index) => (matched.has(index) ? [] : [{ index, section }]));
  return { document, ready: issues.length === 0 && document.sections.length > 0, issues, outdatedFacts, changedSections, removedSections };
}

export function exportJobDocument(
  data: JobWorkspaceData,
  document: JobDocument,
  format: 'markdown' | 'json',
  template: JobExportTemplate | null,
): JobExport {
  const checked = previewJobDocument(data, document);
  if (!checked.ready) throw new Error(checked.issues[0] ?? 'Документ не готов');
  let mapped: Record<string, string> | null = null;
  if (template) {
    mapped = Object.create(null) as Record<string, string>;
    for (const field of template.fields) {
      const value = document.sections
        .filter((section) => section.heading === field.heading)
        .map((section) => section.text)
        .join('\n\n');
      if (field.required && !value) throw new Error(`Площадка требует поле «${field.label}»: добавьте раздел «${field.heading}»`);
      mapped[field.key] = value;
    }
  }
  const body = mapped
    ? Object.entries(mapped)
        .map(([key, value]) => `## ${key}\n\n${value}`)
        .join('\n\n')
    : document.sections.map((section) => `## ${section.heading}\n\n${section.text}`).join('\n\n');
  return {
    filename: `resume-${document.id}-v${document.version}.${format === 'json' ? 'json' : 'md'}`,
    mime: format === 'json' ? 'application/json' : 'text/markdown',
    text: format === 'json' ? JSON.stringify(mapped ? { fields: mapped } : { document }, null, 2) : `# ${document.title}\n\n${body}\n`,
  };
}
