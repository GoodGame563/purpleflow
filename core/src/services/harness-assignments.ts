import fs from 'node:fs';
import path from 'node:path';
import type { Git } from '../git.js';
import type { SnapshotLease } from '../model/snapshot.js';
import type { ProjectMembersService } from './project-members.js';
import { pinKey, type ExecutionBinding, type SnapshotsService } from './snapshots.js';

export type AssignmentScope = Pick<ExecutionBinding, 'projectId' | 'memberVersion' | 'accessVersion' | 'pins' | 'grants'>;
export type AssignmentTarget = {
  projectPath: string;
  runId: string;
  executionId: string;
  isolation: 'read-only' | 'project-only';
  expectedStageSha: string;
};

/** Trusted core port; never accept authority or lease paths from IPC. */
export interface HarnessAssignments {
  capture(target: AssignmentTarget): Promise<AssignmentScope>;
  allocate(target: AssignmentTarget, scope: AssignmentScope): Promise<readonly SnapshotLease[]>;
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a),
    right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function physicalRoot(input: string): string {
  if (!path.isAbsolute(input)) throw new Error('Нужен физический корень зарегистрированного проекта');
  const physical = fs.realpathSync.native(input);
  if (!samePath(input, physical) || !fs.statSync(physical).isDirectory())
    throw new Error('Нужен физический корень зарегистрированного проекта');
  return physical;
}

export function harnessAssignments(services: {
  members(): ProjectMembersService;
  snapshots(): SnapshotsService;
  git(): Git;
}): HarnessAssignments {
  return {
    async capture(target) {
      const members = services.members();
      const root = physicalRoot(target.projectPath);
      const matches = members.listProjectMembers().filter((project) => project.members.some((member) => samePath(member.root, root)));
      if (matches.length !== 1) throw new Error('Проект не зарегистрирован однозначно');
      return members.withProjectAuthority(matches[0].projectId, async ({ project, accessVersion, stages }) => {
        const current = physicalRoot(target.projectPath);
        const selected = project.members.find((member) => samePath(member.root, current));
        if (!samePath(current, root) || !selected) throw new Error('Физический участник проекта изменился');
        const git = services.git();
        const pins: Record<string, string> = {};
        const grants: Record<string, 'read' | 'write'> = {};
        for (const member of project.members) {
          members.verifyMember(member);
          pins[member.repoId] = (await git.head(member.root)).toLowerCase();
          const right = stages.executor?.[member.repoId];
          if (right === 'read' || right === 'write') grants[member.repoId] = target.isolation === 'read-only' ? 'read' : right;
        }
        pinKey(pins);
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(target.expectedStageSha)) throw new Error('Нужна полная ожидаемая ревизия этапа');
        if (pins[selected.repoId] !== target.expectedStageSha.toLowerCase())
          throw new Error('Ревизия выбранного участника изменилась после проверки этапа');
        if (!Object.keys(grants).length) throw new Error('Исполнителю не выдан ни один доступный участник');
        return { projectId: project.projectId, memberVersion: project.version, accessVersion, pins, grants };
      });
    },
    async allocate(target, scope) {
      // capture has released registry authority; bind/allocate revalidate it themselves.
      const snapshots = services.snapshots();
      await snapshots.bind({ ...scope, runId: target.runId, executionId: target.executionId, stageId: 'executor' });
      return snapshots.allocate(target.executionId);
    },
  };
}
