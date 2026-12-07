/** The utility host owns one timer; Core owns schedule/claim decisions. */
export interface BackgroundTimerCore {
  recoverBackground(): Promise<void>;
  tickBackground(now?: number): Promise<void>;
  nextBackgroundDue(): number | null;
  closeBackground(): Promise<void>;
}

export interface BackgroundTimerClock {
  now(): number;
  set(delay: number, work: () => void): unknown;
  clear(handle: unknown): void;
}

const MAX_DELAY = 2_147_483_647;
export function createBackgroundTimer(core: BackgroundTimerCore, clock: BackgroundTimerClock, report: (error: unknown) => void) {
  let ready = false;
  let stopped = false;
  let timer: unknown;
  let running: Promise<void> | null = null;
  let closing: Promise<void> | null = null;
  let starting: Promise<void> | null = null;
  const clear = () => {
    if (timer !== undefined) clock.clear(timer);
    timer = undefined;
  };
  const changed = () => {
    clear();
    if (!ready || stopped || running) return;
    let due: number | null;
    try {
      due = core.nextBackgroundDue();
    } catch (error) {
      report(error);
      return;
    }
    if (due === null) return;
    if (!Number.isSafeInteger(due) || due < 0) {
      report(new Error('Invalid background due instant'));
      return;
    }
    timer = clock.set(Math.min(MAX_DELAY, Math.max(0, due - clock.now())), () => {
      timer = undefined;
      if (stopped) return;
      let failed = false;
      running = Promise.resolve()
        .then(() => {
          if (!stopped) return core.tickBackground(clock.now());
        })
        .catch((error) => {
          failed = true;
          report(error);
        })
        .finally(() => {
          running = null;
          if (!failed) changed();
        });
    });
  };
  return {
    changed,
    start(): Promise<void> {
      if (stopped || ready) return Promise.resolve();
      starting ??= core.recoverBackground().then(() => {
        if (stopped) return;
        ready = true;
        changed();
      });
      return starting;
    },
    close(): Promise<void> {
      stopped = true;
      clear();
      // closeBackground closes Core admission immediately, before awaiting work.
      closing ??= Promise.allSettled([core.closeBackground(), running, starting]).then((results) => {
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map((result) => result.reason),
            'Background shutdown failed',
          );
      });
      return closing;
    },
  };
}
