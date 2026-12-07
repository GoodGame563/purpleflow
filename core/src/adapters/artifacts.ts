import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Persist adapter-provided text bytes only under a core-generated operation directory. */
export function writeArtifact(profileDir: string, operationKey: string, artifacts: Record<string, string>): string[] {
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(operationKey)) throw new Error('ARTIFACT');
  const root = path.resolve(profileDir, 'adapters', 'artifacts');
  const operationDir = path.join(root, operationKey);
  for (const dir of [path.resolve(profileDir), path.join(path.resolve(profileDir), 'adapters'), root, operationDir]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      path.resolve(fs.realpathSync(dir)).toLowerCase() !== path.resolve(dir).toLowerCase()
    )
      throw new Error('ARTIFACT');
  }
  const ids = Object.keys(artifacts).sort();
  for (const id of ids) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || typeof artifacts[id] !== 'string') throw new Error('ARTIFACT');
    const bytes = Buffer.from(artifacts[id]!, 'utf8');
    const target = path.join(operationDir, `${id}.txt`);
    if (fs.existsSync(target)) {
      const current = fs.readFileSync(target);
      if (!current.equals(bytes)) throw new Error('ARTIFACT_CONFLICT');
      continue;
    }
    const temp = path.join(operationDir, `.${id}.${randomUUID()}.tmp`);
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(temp, target);
    } catch (error) {
      try {
        fs.unlinkSync(temp);
      } catch {
        /* keep the original artifact failure */
      }
      if (
        fs.existsSync(target) &&
        createHash('sha256').update(fs.readFileSync(target)).digest('hex') === createHash('sha256').update(bytes).digest('hex')
      )
        continue;
      throw error;
    }
  }
  return ids;
}
