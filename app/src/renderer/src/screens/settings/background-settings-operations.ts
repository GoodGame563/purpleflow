import type { BackgroundDesktopStatus, PurpleFlowBridge } from '../../../../shared/ipc';

export type BackgroundSettingsApi = Pick<PurpleFlowBridge['settings'], 'backgroundStatus' | 'setBackgroundAutostart'>;
type State = { status: BackgroundDesktopStatus | null; busy: boolean; loading: boolean; error: string };

/** Reads observe the OS. Only setAutostart, called from the owner's button, changes registration. */
export class BackgroundSettingsOperations {
  private state: State = { status: null, busy: false, loading: false, error: '' };
  private listeners = new Set<() => void>();
  private epoch = 0;
  private alive = true;
  constructor(private api: BackgroundSettingsApi) {}
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  dispose() {
    this.alive = false;
    this.listeners.clear();
  }
  private update(patch: Partial<State>) {
    if (!this.alive) return;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  async refresh() {
    if (!this.alive || this.state.busy) return;
    const epoch = ++this.epoch;
    this.update({ loading: true });
    try {
      const status = await this.api.backgroundStatus();
      if (epoch === this.epoch) this.update({ status, error: '' });
    } catch (error) {
      if (epoch === this.epoch) this.update({ status: null, error: message(error) });
    } finally {
      if (epoch === this.epoch) this.update({ loading: false });
    }
  }
  async setAutostart(enabled: boolean) {
    if (!this.alive || this.state.busy || !this.state.status?.login.supported || this.state.status.login.error) return;
    const epoch = ++this.epoch;
    this.update({ busy: true, loading: false, error: '' });
    try {
      const status = await this.api.setBackgroundAutostart(enabled);
      if (epoch === this.epoch) this.update({ status });
    } catch (error) {
      if (epoch === this.epoch) this.update({ status: null, error: message(error) });
    } finally {
      if (epoch === this.epoch) this.update({ busy: false });
    }
  }
}

function message(error: unknown) {
  return String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}
