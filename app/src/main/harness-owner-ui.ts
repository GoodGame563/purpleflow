import fs from 'node:fs';
import path from 'node:path';

export const HARNESS_NOTIFICATION_TEXT = 'Harness: требуется ваше участие. Откройте центр запросов.' as const;

export type HarnessNotificationOutcome = 'delivered' | 'failed' | 'unknown';

export interface HarnessNotificationInput {
  requestId: string;
  requestVersion: number;
  text: typeof HARNESS_NOTIFICATION_TEXT;
}

export interface HarnessNotificationPorts {
  supported(): boolean;
  create(options: { title: 'Harness'; body: typeof HARNESS_NOTIFICATION_TEXT; silent: true }): {
    on(event: 'show' | 'failed' | 'click', listener: () => void): unknown;
    show(): void;
  };
  onClick(requestId: string, requestVersion: number): void | Promise<void>;
  setTimeout?(callback: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
  timeoutMs?: number;
}

export interface HarnessArtifactProof {
  path: string;
  dev: string;
  ino: string;
}

export interface HarnessArtifactPorts {
  reveal(path: string): void;
}

const ARTIFACT_UNAVAILABLE = 'HARNESS_ARTIFACT_UNAVAILABLE';

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ownKeys = Reflect.ownKeys(value);
  return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Deliver one fixed, non-sensitive participation notification. It never retries or answers. */
export function showHarnessNotification(
  input: HarnessNotificationInput,
  ports: HarnessNotificationPorts,
): Promise<HarnessNotificationOutcome> {
  let requestId: string;
  let requestVersion: number;
  try {
    if (!exactRecord(input, ['requestId', 'requestVersion', 'text'])) return Promise.resolve('failed');
    requestId = input.requestId;
    requestVersion = input.requestVersion;
    if (
      typeof requestId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(requestId) ||
      !Number.isSafeInteger(requestVersion) ||
      requestVersion < 1 ||
      input.text !== HARNESS_NOTIFICATION_TEXT
    )
      return Promise.resolve('failed');
  } catch {
    return Promise.resolve('failed');
  }
  let supported: boolean;
  try {
    supported = ports.supported();
  } catch {
    return Promise.resolve('unknown');
  }
  if (!supported) return Promise.resolve('failed');

  let notification: ReturnType<HarnessNotificationPorts['create']>;
  try {
    notification = ports.create({ title: 'Harness', body: HARNESS_NOTIFICATION_TEXT, silent: true });
  } catch {
    return Promise.resolve('unknown');
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: unknown;
    const scheduler =
      ports.setTimeout && ports.clearTimeout
        ? { set: ports.setTimeout, clear: ports.clearTimeout }
        : {
            set: (callback: () => void, ms: number) => setTimeout(callback, ms),
            clear: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
          };
    const finish = (outcome: HarnessNotificationOutcome) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        try {
          scheduler.clear(timer);
        } catch {
          // Timer cleanup must not change the delivery result.
        }
      }
      resolve(outcome);
    };

    try {
      notification.on('show', () => finish('delivered'));
      notification.on('failed', () => finish('failed'));
      notification.on('click', () => {
        try {
          Promise.resolve(ports.onClick(requestId, requestVersion)).catch(() => undefined);
        } catch {
          // A click only requests navigation; it never answers or starts the paused work.
        }
      });
      timer = scheduler.set(() => finish('unknown'), ports.timeoutMs ?? 5000);
      notification.show();
    } catch {
      finish('unknown');
    }
  });
}

function validLocalWindowsPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 4 || value.includes('\0')) return false;
  if (!/^[a-z]:\\/i.test(value) || !path.win32.isAbsolute(value)) return false;
  if (value.startsWith('\\\\') || /^\\\\[?.]\\/.test(value)) return false;
  if (value.slice(2).includes(':')) return false;
  const normalized = path.win32.normalize(value);
  if (normalized !== value || value.includes('/')) return false;
  const components = value.slice(3).split('\\');
  if (components.length === 0 || components.some((component) => !component || /[<>:"|?*\x00-\x1f]/u.test(component))) return false;
  return components.every((component) => {
    if (/[. ]$/u.test(component)) return false;
    const deviceStem = component.split('.')[0].replace(/[. ]+$/u, '');
    return !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/iu.test(deviceStem);
  });
}

function validateArtifact(proof: HarnessArtifactProof): string {
  if (
    !exactRecord(proof, ['path', 'dev', 'ino']) ||
    !validLocalWindowsPath(proof.path) ||
    typeof proof.dev !== 'string' ||
    typeof proof.ino !== 'string' ||
    proof.dev.length === 0 ||
    proof.ino.length === 0
  )
    throw new Error(ARTIFACT_UNAVAILABLE);

  const artifactPath = proof.path;
  try {
    const stat = fs.lstatSync(artifactPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) throw new Error(ARTIFACT_UNAVAILABLE);
    if (stat.dev.toString() !== proof.dev || stat.ino.toString() !== proof.ino) throw new Error(ARTIFACT_UNAVAILABLE);
    if (fs.realpathSync.native(artifactPath) !== artifactPath) throw new Error(ARTIFACT_UNAVAILABLE);
    return artifactPath;
  } catch {
    throw new Error(ARTIFACT_UNAVAILABLE);
  }
}

/** Reveal a proved local artifact in its folder. The caller must be private main code. */
export function revealHarnessArtifact(proof: HarnessArtifactProof, ports: HarnessArtifactPorts): void {
  // Validate exact shape and identity immediately before passing only the path to the reveal port.
  let captured: HarnessArtifactProof;
  try {
    if (!exactRecord(proof, ['path', 'dev', 'ino'])) throw new Error(ARTIFACT_UNAVAILABLE);
    captured = { path: proof.path, dev: proof.dev, ino: proof.ino };
  } catch {
    throw new Error(ARTIFACT_UNAVAILABLE);
  }
  const artifactPath = validateArtifact(captured);
  try {
    ports.reveal(artifactPath);
  } catch {
    throw new Error(ARTIFACT_UNAVAILABLE);
  }
}
