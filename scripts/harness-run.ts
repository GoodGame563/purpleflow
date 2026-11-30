// JSON stdin/stdout interface. Import this checkout directly, not a sibling workspace's node_modules symlink.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Orchestrator } from '../core/src/orchestrator.js';
import type { CoreSettings } from '../core/src/types.js';
import { setTimeout } from 'node:timers/promises';

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 2000000) throw new Error('Input too large');
  }
  const input = JSON.parse(raw);
  const dataDir = input.dataDir ?? process.env.HARNESS_DATA_DIR;
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('Absolute dataDir or HARNESS_DATA_DIR required');
  const core = new Orchestrator({
    dataDir,
    promptsDir: fileURLToPath(new URL('../core/prompts/', import.meta.url)),
    env: process.env,
    // Harness methods do not use legacy pipeline settings or require any configured LLM.
    getSettings: () => ({}) as CoreSettings,
  });
  switch (input.action) {
    case 'get-default':
      return core.getHarnessWorkflow(input.projectPath);
    case 'save':
      return core.saveHarnessWorkflow(input.projectPath, input.workflow);
    case 'start': {
      let run = await core.startHarnessRun(input.projectPath, input.request, input.workflow);
      while (run.status === 'running') {
        await setTimeout(50);
        const current = await core.getHarnessRun(run.id);
        if (!current) throw new Error('Started Harness run disappeared');
        run = current;
      }
      return run;
    }
    case 'get':
      return core.getHarnessRun(input.id);
    case 'list':
      return core.listHarnessRuns(input.projectPath);
    case 'evidence':
      return core.recordHarnessEvidence(input.id, input.stageId, input.evidence);
    case 'retry':
      return core.retryHarnessRun(input.id);
    default:
      throw new Error('Unknown action: expected get-default/save/start/get/list/evidence/retry');
  }
}

try {
  const result = await main();
  process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: (error as Error).message }) + '\n');
  process.exitCode = 1;
}
