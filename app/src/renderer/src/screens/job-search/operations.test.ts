import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { JobSearchApi, JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import { executeJobCommand } from './operations';
import { ownerTextProvenance } from './draft';
import { ProfileEditor, ExperienceEditor } from './ProfileEditors';
import { DocumentEditor } from './DocumentEditor';
import { TemplateEditor } from './TemplateEditor';
import { mergeJobDraft } from './useJobDraft';
import { ApplicationPanel } from './Applications';
import { SourceHistory } from './SourceOnboarding';

test('successful create retains its identity when refresh fails so editors continue the saved record', async () => {
  let writes = 0;
  const api: JobSearchApi = {
    getJobSearchWorkspace: async () => {
      throw new Error('Temporary read failure');
    },
    applyJobSearchCommand: async () => {
      writes++;
      return { ok: true, revision: 1, reference: { id: 'saved-profile', version: 1 } };
    },
  };
  const outcome = await executeJobCommand(api, 'p', 0, {
    kind: 'saveProfile',
    input: { name: 'Профиль', directions: [], constraints: [], preferences: [], notes: '' },
  });
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.result.reference?.id, 'saved-profile');
  assert.equal(outcome.refreshFailed, true);
  assert.equal(writes, 1);
});
test('import preview distinguishes unconfirmed text from an owner-confirmed section', () => {
  assert.match(ownerTextProvenance({ confirmedByOwner: false }), /не подтверждён/);
  assert.match(ownerTextProvenance({ confirmedByOwner: true }), /^Текст подтверждён/);
});

test('uncertain application handoff refreshes journal state even when the command receipt failed', async () => {
  let reads = 0;
  const api: JobSearchApi = {
    applyJobSearchCommand: async () => ({ ok: false, code: 'unavailable', revision: 3, message: 'Unknown result', refreshRequired: true }),
    getJobSearchWorkspace: async () => {
      reads++;
      throw new Error('Journal temporarily unavailable');
    },
  };
  const outcome = await executeJobCommand(api, 'p', 2, { kind: 'submitApplication', applicationId: 'original-intent' });
  assert.equal(reads, 1);
  assert.equal(outcome.refreshFailed, true);
  assert.equal(outcome.view, null);
  assert.equal(outcome.result.ok, false);
});

test('lost renderer IPC response after a possible send refreshes the same intent and locks stale data on read failure', async () => {
  let reads = 0;
  const commands: unknown[] = [];
  const api: JobSearchApi = {
    applyJobSearchCommand: async (_project, command) => {
      commands.push(command);
      throw new Error('private IPC diagnostic');
    },
    getJobSearchWorkspace: async () => {
      reads++;
      throw new Error('read outage');
    },
  };
  const result = await executeJobCommand(api, 'p', 9, { kind: 'submitApplication', applicationId: 'original-intent' });
  assert.equal(reads, 1);
  assert.equal(commands.length, 1);
  assert.equal(result.refreshFailed, true);
  assert.ok(!result.result.ok && result.result.refreshRequired);
  assert.ok(!JSON.stringify(result.result).includes('private IPC'));
});

test('prepared card renders exact vacancy identity and safe sole receipt link', () => {
  const workspace = {
    state: 'available',
    reason: '',
    options: [],
    items: [
      {
        prepared: {
          id: 'a',
          createdAt: 'now',
          option: { id: 'o', title: 'Fixture', accountId: 'account', destination: 'fixture', mode: 'automatic' },
          vacancy: {
            title: 'Role',
            company: 'Company',
            reference: { sourceId: 'source', accountId: 'owner', id: 'exact-post-id', version: 'v9' },
          },
          resume: { reference: { id: 'cv', version: 1 }, documentHash: 'hash' },
          letter: null,
          resumeTemplate: null,
          binding: { input: {} },
        },
        receiptState: 'known',
        operation: { state: 'succeeded', seq: 1, url: 'https://synthetic.example/receipt/a' },
        staleOption: false,
        issue: null,
      },
    ],
  } as unknown as Parameters<typeof ApplicationPanel>[0]['workspace'];
  const props = { workspace, documents: [], templates: [], vacancies: [], previews: [], onCommand: async () => null };
  const html = renderToStaticMarkup(createElement(ApplicationPanel, props));
  assert.match(html, /exact-post-id/);
  assert.match(html, /v9/);
  assert.match(html, /https:\/\/synthetic.example\/receipt\/a/);
  workspace.items[0].operation!.url = 'javascript:alert(1)';
  assert.ok(!renderToStaticMarkup(createElement(ApplicationPanel, props)).includes('javascript:'));
});

test('source history keeps previous version and unknown preparation visible without claiming current authority', () => {
  const source = {
    id: 'old-source',
    version: 1,
    address: 'https://synthetic.example/',
    desiredOperations: ['search'] as const,
    existingConnectionId: null,
  };
  const html = renderToStaticMarkup(
    createElement(SourceHistory, {
      data: {
        sources: [source],
        links: [
          {
            kind: 'task',
            source: { id: source.id, version: 1 },
            requestKey: 'original-request',
            task: null,
            state: 'unknown',
            reason: 'New source',
          },
        ],
      },
    }),
  );
  assert.match(html, /https:\/\/synthetic.example/);
  assert.match(html, /original-request/);
  assert.match(html, /исход неизвестен/);
  assert.match(html, /прежние настройки/);
});
test('utility buttons in all workspace forms explicitly avoid native form submission', () => {
  const view = { profiles: [], facts: [], documents: [], templates: [], history: [], previews: [] } as unknown as JobWorkspaceView;
  for (const component of [ProfileEditor, ExperienceEditor, DocumentEditor, TemplateEditor]) {
    const html = renderToStaticMarkup(createElement(component, { view, apply: async () => null }));
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    assert.ok(buttons.length >= 2);
    assert.equal(buttons.filter((button) => /type="submit"/.test(button)).length, 1);
    assert.ok(buttons.every((button) => /type="(button|submit)"/.test(button)));
  }
});

test('stale title edit is merged with the other editor notes while overlapping edits require explicit resolution', () => {
  const base = { name: 'Профиль', notes: 'Старая заметка', constraints: [] };
  const mine = { ...base, name: 'Моё название' };
  const current = { ...base, notes: 'Новая заметка второго редактора' };
  const nonoverlap = mergeJobDraft(base, mine, current);
  assert.deepEqual(nonoverlap.conflicts, []);
  assert.deepEqual(nonoverlap.merged, { ...current, name: mine.name });
  const overlap = mergeJobDraft(base, { ...mine, notes: 'Мои заметки' }, current);
  assert.equal(overlap.conflicts.length, 1);
  assert.equal(overlap.conflicts[0].field, 'notes');
  assert.equal(overlap.conflicts[0].current, current.notes);
  assert.equal(overlap.conflicts[0].mine, 'Мои заметки');
});

test('confirmation of an old fact payload never approves unseen concurrent text or provenance', () => {
  const base = { id: 'fact', kind: 'project', title: 'Fact', text: 'Seen text', source: 'Seen source', confirmed: false };
  const mine = { ...base, confirmed: true };
  for (const change of [{ text: 'Unseen text' }, { source: 'Unseen source' }, { kind: 'achievement' }, { title: 'Unseen title' }]) {
    const merged = mergeJobDraft(base, mine, { ...base, ...change }).merged;
    assert.equal(merged.confirmed, false);
  }
  assert.equal(mergeJobDraft(base, mine, base).merged.confirmed, true);
  const { id, ...withoutId } = base;
  assert.equal(mergeJobDraft(base, mine, { ...withoutId, id }).merged.confirmed, true);
});

test('reverse interleaving cannot carry confirmation of old content onto a locally edited unconfirmed fact', () => {
  const base = { id: 'fact', kind: 'project', title: 'Fact', text: 'Old text', source: 'Seen source', confirmed: false };
  const mine = { ...base, text: 'New unconfirmed text' };
  const otherConfirmation = { ...base, confirmed: true };
  const merged = mergeJobDraft(base, mine, otherConfirmation).merged;
  assert.equal(merged.text, mine.text);
  assert.equal(merged.confirmed, false);
  const confirmedBase = { ...base, confirmed: true };
  assert.equal(mergeJobDraft(confirmedBase, { ...confirmedBase, confirmed: false }, confirmedBase).merged.confirmed, false);
  assert.equal(mergeJobDraft(confirmedBase, confirmedBase, { ...confirmedBase, confirmed: false }).merged.confirmed, false);
  assert.equal(mergeJobDraft(base, base, otherConfirmation).merged.confirmed, true);
});
