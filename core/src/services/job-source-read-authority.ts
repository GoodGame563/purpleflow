import type { JobSourceReadAuthority } from '../model/job-search-source-read.js';
import type { ProjectMembersService } from './project-members.js';
import { hashJobValue } from './job-search-documents.js';

/** Private synchronous lease. A new membership or access generation requires a new owner request. */
export function captureJobSourceReadAuthority(
  members: ProjectMembersService,
  projectId: string,
  assertOpen: () => void,
): JobSourceReadAuthority {
  const current = () => {
    assertOpen();
    const project = members.getMembers(projectId);
    if (!project.members.length) throw new Error('JOB_SOURCE_PROJECT_UNAVAILABLE');
    for (const member of project.members) members.verifyMember(member);
    const access = members.getProjectAccess(projectId);
    if (access.memberVersion !== project.version) throw new Error('JOB_SOURCE_PROJECT_CHANGED');
    return hashJobValue({ project, access });
  };
  const captured = current();
  return {
    assertCurrent() {
      if (current() !== captured) throw new Error('JOB_SOURCE_PROJECT_CHANGED');
    },
  };
}
