import fs from 'node:fs';
import path from 'node:path';
import type { HarnessJointCandidate } from '../model/harness.js';
import type { Pins } from '../model/snapshot.js';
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

export type VerifiedProducer = { runId: string; executionId: string; cycle: number; assignment: AssignmentScope };
export type JointResolveInput = {
  projectPath: string;
  runId: string;
  cycle: number;
  checkExecutionId: string;
  producers: readonly VerifiedProducer[];
};
export function jointPins(value: unknown): Pins {
  if (!value || typeof value !== 'object') throw new Error('Нужны полные совместные pins');
  const result: Record<string, string> = Object.create(null);
  if (Array.isArray(value)) {
    for (const pair of value) {
      if (
        !pair ||
        typeof pair !== 'object' ||
        Object.keys(pair).length !== 2 ||
        typeof pair.repoId !== 'string' ||
        typeof pair.oid !== 'string' ||
        Object.hasOwn(result, pair.repoId)
      )
        throw new Error('Повтор или некорректная пара pins');
      result[pair.repoId] = pair.oid;
    }
  } else {
    for (const [id, oid] of Object.entries(value)) {
      if (typeof oid !== 'string') throw new Error('Нужен полный commit OID');
      result[id] = oid;
    }
  }
  pinKey(result);
  return Object.fromEntries(
    Object.keys(result)
      .sort()
      .map((id) => [id, result[id].toLowerCase()]),
  );
}
export function sameJointPins(a: Pins, b: Pins): boolean {
  return pinKey(a) === pinKey(b);
}

/** Trusted core port; never accept authority or lease paths from IPC. */
export interface HarnessAssignments {
  projectMemberRoots?(projectPath: string): Promise<readonly string[]>;
  capture(target: AssignmentTarget): Promise<AssignmentScope>;
  allocate(target: AssignmentTarget, scope: AssignmentScope): Promise<readonly SnapshotLease[]>;
  resolveJoint?(input: JointResolveInput): Promise<HarnessJointCandidate>;
  allocateJoint?(runId: string, candidate: HarnessJointCandidate): Promise<readonly SnapshotLease[]>;
  verifyJointCheck?(candidate: HarnessJointCandidate): Promise<void>;
  withJointAuthority?<T>(candidate: HarnessJointCandidate, fn: () => T): Promise<T>;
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
  const uniqueProject = (root: string, projectId: string) => {
    const matches = services
      .members()
      .listProjectMembers()
      .filter((project) => project.members.some((member) => samePath(member.root, root)));
    if (matches.length !== 1 || matches[0].projectId !== projectId) throw new Error('Физический проект совместной проверки неоднозначен');
  };
  const currentAuthority = async <T>(
    candidate: Pick<HarnessJointCandidate, 'projectId' | 'memberVersion' | 'accessVersion' | 'pins'>,
    fn: () => T,
  ) =>
    services.members().withProjectAuthority(candidate.projectId, ({ project, accessVersion, stages }) => {
      if (
        project.version !== candidate.memberVersion ||
        accessVersion !== candidate.accessVersion ||
        project.members.length !== Object.keys(candidate.pins).length ||
        project.members.some((member) => !Object.hasOwn(candidate.pins, member.repoId))
      )
        throw new Error('Состав или права совместного кандидата изменились');
      for (const member of project.members) {
        services.members().verifyMember(member);
        uniqueProject(member.root, candidate.projectId);
        if (stages.checks?.[member.repoId] !== 'read' && stages.checks?.[member.repoId] !== 'write')
          throw new Error(`Проверке не выдано чтение ${member.repoId}`);
      }
      return fn();
    });
  return {
    async projectMemberRoots(projectPath) {
      const root = physicalRoot(projectPath);
      const projects = services
        .members()
        .listProjectMembers()
        .filter((project) => project.members.some((member) => samePath(member.root, root)));
      if (projects.length !== 1) throw new Error('Registered physical project is missing or ambiguous');
      return services.members().withProjectAuthority(projects[0].projectId, ({ project }) => {
        if (!project.members.some((member) => samePath(member.root, physicalRoot(projectPath))))
          throw new Error('Physical project member changed');
        for (const member of project.members) {
          services.members().verifyMember(member);
          uniqueProject(member.root, project.projectId);
        }
        return project.members.map((member) => member.root);
      });
    },
    async resolveJoint(input) {
      if (
        !input.producers.length ||
        new Set(input.producers.map((p) => p.runId)).size !== input.producers.length ||
        new Set(input.producers.map((p) => p.executionId)).size !== input.producers.length
      )
        throw new Error('Нужны уникальные завершённые производители');
      const first = input.producers[0].assignment;
      const sourcePins = jointPins(first.pins),
        pins: Record<string, string> = { ...sourcePins };
      const changed = new Set<string>();
      for (const producer of input.producers) {
        const scope = producer.assignment;
        if (
          scope.projectId !== first.projectId ||
          scope.memberVersion !== first.memberVersion ||
          scope.accessVersion !== first.accessVersion ||
          !sameJointPins(sourcePins, scope.pins)
        )
          throw new Error('Производители имеют разные исходные pins или полномочия');
        const sealed = jointPins(await services.snapshots().seal(producer.executionId));
        if (
          Object.keys(sealed).length !== Object.keys(sourcePins).length ||
          Object.keys(sealed).some((id) => !Object.hasOwn(sourcePins, id))
        )
          throw new Error('Опечатанный состав не совпадает');
        for (const [id, oid] of Object.entries(sealed))
          if (oid !== sourcePins[id]) {
            if (scope.grants[id] !== 'write' || changed.has(id)) throw new Error(`Изменение без уникальной write-аренды: ${id}`);
            changed.add(id);
            pins[id] = oid;
          }
      }
      const members = services.members();
      const root = physicalRoot(input.projectPath);
      return members.withProjectAuthority(first.projectId, ({ project, accessVersion, stages }) => {
        if (
          project.version !== first.memberVersion ||
          accessVersion !== first.accessVersion ||
          project.members.length !== Object.keys(sourcePins).length ||
          project.members.some((member) => !Object.hasOwn(sourcePins, member.repoId))
        )
          throw new Error('Состав или ACL изменились');
        uniqueProject(root, first.projectId);
        const selected = project.members.filter((member) => samePath(member.root, root));
        if (selected.length !== 1) throw new Error('Выбранный физический участник неоднозначен');
        for (const member of project.members) {
          members.verifyMember(member);
          if (!['read', 'write'].includes(stages.checks?.[member.repoId] ?? 'none'))
            throw new Error(`Проверке не выдано чтение ${member.repoId}`);
        }
        return {
          projectId: project.projectId,
          memberVersion: project.version,
          accessVersion,
          sourcePins,
          pins: jointPins(pins),
          key: pinKey(pins),
          primaryRepoId: selected[0].repoId,
          producers: input.producers.map(({ runId, executionId, cycle }) => ({ runId, executionId, cycle })),
          checkExecutionId: input.checkExecutionId,
          cycle: input.cycle,
        };
      });
    },
    async allocateJoint(runId, candidate) {
      await currentAuthority(candidate, () => undefined);
      const snapshots = services.snapshots();
      await snapshots.bind({
        projectId: candidate.projectId,
        memberVersion: candidate.memberVersion,
        accessVersion: candidate.accessVersion,
        runId,
        stageId: 'checks',
        executionId: candidate.checkExecutionId,
        pins: candidate.pins,
        grants: Object.fromEntries(Object.keys(candidate.pins).map((id) => [id, 'read' as const])),
      });
      return snapshots.allocate(candidate.checkExecutionId);
    },
    async verifyJointCheck(candidate) {
      await currentAuthority(candidate, () => undefined);
      if (!sameJointPins(await services.snapshots().seal(candidate.checkExecutionId), candidate.pins))
        throw new Error('Read-аренды проверки изменились');
    },
    withJointAuthority: currentAuthority,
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
          if (member.repoId === selected.repoId && (right === 'read' || right === 'write'))
            grants[member.repoId] = target.isolation === 'read-only' ? 'read' : right;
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
      const members = services.members();
      await members.withProjectAuthority(scope.projectId, ({ project }) => {
        const root = physicalRoot(target.projectPath);
        const selected = project.members.filter((member) => samePath(member.root, root));
        if (selected.length !== 1) throw new Error('Выбранный физический участник неоднозначен');
        members.verifyMember(selected[0]);
        const grants = Object.keys(scope.grants);
        if (grants.length !== 1 || grants[0] !== selected[0].repoId)
          throw new Error('Сохранённые права не ограничены выбранным участником');
        if (
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(target.expectedStageSha) ||
          scope.pins[selected[0].repoId] !== target.expectedStageSha.toLowerCase()
        )
          throw new Error('Сохранённая ревизия выбранного участника не совпадает с этапом');
        if (target.isolation === 'read-only' && scope.grants[grants[0]] !== 'read')
          throw new Error('Сохранённые права несовместимы с read-only');
      });
      // capture has released registry authority; bind/allocate revalidate it themselves.
      const snapshots = services.snapshots();
      await snapshots.bind({ ...scope, runId: target.runId, executionId: target.executionId, stageId: 'executor' });
      return snapshots.allocate(target.executionId);
    },
  };
}
