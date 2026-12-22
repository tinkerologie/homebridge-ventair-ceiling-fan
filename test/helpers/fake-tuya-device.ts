import type { DpValue } from '../../src/dps.js';
import type { DpsListener, TuyaDevice } from '../../src/tuya/device.js';

export interface FakeTuyaDeviceOptions {
  /**
   * Mirror `TuyapiDevice`'s confirmed-write broadcast: emit the written datapoints
   * to `onDps` listeners before `set()` resolves. Defaults to `false` so legacy unit
   * tests that assert single-notification behavior stay unaffected until opted in.
   */
  echoOnSet?: boolean;
}

/** In-memory Tuya Transport test double. No network, no timers. */
export class FakeTuyaDevice implements TuyaDevice {
  connected = false;
  state: Record<string, DpValue> = {};
  readonly writes: Record<string, DpValue>[] = [];
  echoOnSet: boolean;

  private dpsListeners: DpsListener[] = [];
  private connectedListeners: (() => void)[] = [];
  private disconnectedListeners: (() => void)[] = [];

  constructor(options: FakeTuyaDeviceOptions = {}) {
    this.echoOnSet = options.echoOnSet ?? false;
  }

  async connect(): Promise<void> {
    this.connected = true;
    for (const listener of [...this.connectedListeners]) {
      listener();
    }
  }

  disconnect(): void {
    this.connected = false;
    for (const listener of [...this.disconnectedListeners]) {
      listener();
    }
  }

  async set(dps: Record<string, DpValue>): Promise<void> {
    const copy = { ...dps };
    this.writes.push(copy);
    Object.assign(this.state, copy);
    if (this.echoOnSet) {
      this.emitDps(copy);
    }
  }

  async get(): Promise<Record<string, DpValue>> {
    return { ...this.state };
  }

  onDps(listener: DpsListener): () => void {
    this.dpsListeners.push(listener);
    return () => {
      const i = this.dpsListeners.indexOf(listener);
      if (i !== -1) {
        this.dpsListeners.splice(i, 1);
      }
    };
  }

  onConnected(listener: () => void): void {
    this.connectedListeners.push(listener);
  }

  onDisconnected(listener: () => void): void {
    this.disconnectedListeners.push(listener);
  }

  /** Test helper: simulate the Fan pushing state over the Transport. */
  emitDps(dps: Record<string, DpValue>): void {
    const copy = { ...dps };
    Object.assign(this.state, copy);
    for (const listener of [...this.dpsListeners]) {
      listener(copy);
    }
  }
}
