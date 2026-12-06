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
