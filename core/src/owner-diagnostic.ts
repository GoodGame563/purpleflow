export type OwnerPhase = 'options' | 'helper-spawn' | 'ready' | 'admission' | 'start' | 'input' | 'running' | 'terminal';
const phases: readonly OwnerPhase[] = ['options', 'helper-spawn', 'ready', 'admission', 'start', 'input', 'running', 'terminal'];
const osCodes = [
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOEXEC',
  'EINVAL',
  'ENOMEM',
  'EMFILE',
  'ENFILE',
  'ENOTDIR',
  'EISDIR',
  'EIO',
  'EPIPE',
  'ECONNRESET',
  'EBADF',
  'EAGAIN',
  'UNKNOWN',
  'OTHER',
] as const;
export type OwnerOsCode = (typeof osCodes)[number];
const admissionReasons = [
  'target-before',
  'binary-before',
  'callback',
  'binding',
  'cwd',
  'target-after',
  'ready-deadline',
  'admission-deadline',
  'binary-after',
  'helper-error',
] as const;
export type OwnerAdmissionReason = (typeof admissionReasons)[number];
/** Observed transport progress only. Neither START nor this diagnostic proves a send, absence or local stop. */
export interface OwnerDiagnostic {
  version: 1;
  phase: OwnerPhase;
  startSent: boolean;
  osCode?: OwnerOsCode;
  failure?: 'OWNER_BAD_OPTIONS' | 'OWNER_UNAVAILABLE' | 'OWNER_OTHER';
  /** First failed admission guard only; never a passed check or authority to replay. */
  reason?: OwnerAdmissionReason;
}
/** Do not read a message/path/errno/syscall or invoke an untrusted code getter. */
export function ownerOsCode(error: unknown): OwnerOsCode | undefined {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    if (!descriptor) return undefined;
    if (!Object.hasOwn(descriptor, 'value')) return 'OTHER';
    return typeof descriptor.value === 'string' && osCodes.includes(descriptor.value as OwnerOsCode)
      ? (descriptor.value as OwnerOsCode)
      : 'OTHER';
  } catch {
    return 'OTHER';
  }
}
/** Closed projection shared by error transport and the existing private journal validator. */
export function projectOwnerDiagnostic(value: unknown): OwnerDiagnostic | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
      return;
    const descriptors = Object.getOwnPropertyDescriptors(value),
      keys = Reflect.ownKeys(value);
    if (
      keys.some((key) => typeof key !== 'string' || !['version', 'phase', 'startSent', 'osCode', 'failure', 'reason'].includes(key)) ||
      Object.values(descriptors).some((property) => !property.enumerable || !Object.hasOwn(property, 'value'))
    )
      return;
    const row = value as Partial<OwnerDiagnostic>;
    if (
      row.version !== 1 ||
      typeof row.phase !== 'string' ||
      !phases.includes(row.phase) ||
      typeof row.startSent !== 'boolean' ||
      (row.osCode !== undefined && (typeof row.osCode !== 'string' || !osCodes.includes(row.osCode))) ||
      (row.failure !== undefined &&
        (typeof row.failure !== 'string' || !['OWNER_BAD_OPTIONS', 'OWNER_UNAVAILABLE', 'OWNER_OTHER'].includes(row.failure))) ||
      (row.reason !== undefined &&
        (typeof row.reason !== 'string' ||
          !admissionReasons.includes(row.reason) ||
          row.phase !== 'admission' ||
          row.startSent !== false ||
          row.failure === undefined))
    )
      return;
    if (
      (['options', 'helper-spawn', 'ready', 'admission'].includes(row.phase) && row.startSent) ||
      (['input', 'running', 'terminal'].includes(row.phase) && !row.startSent)
    )
      return;
    return Object.freeze({
      version: 1,
      phase: row.phase,
      startSent: row.startSent,
      ...(row.osCode !== undefined ? { osCode: row.osCode } : {}),
      ...(row.failure !== undefined ? { failure: row.failure } : {}),
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
    });
  } catch {
    return undefined;
  }
}
