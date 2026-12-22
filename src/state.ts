import type { Logging } from 'homebridge';

import type { VentairDevice } from './config.js';
import {
  type DpValue,
  type FanDirection,
  type FanState,
  MAX_SPEED_STEP,
  MODE_NORMAL,
  MODE_SLEEP,
  percentToStep,
  toDps,
  toFanState,
} from './dps.js';
import { sanitizeLogLabel } from './log.js';
import type { TuyaDevice } from './tuya/device.js';

export type StateChangeListener = (patch: Partial<FanState>, state: Readonly<FanState>) => void;

/**
 * Single source of truth for one ceiling fan's state across both HomeKit (HAP) and
 * Matter. Owns the optimistic state snapshot, per-key write versioning, last
 * device-confirmed values, and version-gated rollback on failed writes so neither
 * protocol surface ever maintains a duplicate state tracker.
 */
export class FanStateManager {
  readonly state: FanState = {
    power: false,
    mode: MODE_NORMAL,
    speedStep: 0,
    direction: 'forward',
    lightPower: false,
    lightBrightness: 100,
  };

  /**
   * Which `write()` call last touched each key of `state`. Lets a failed write's
   * rollback tell "nobody has touched this key since me" apart from "a newer write
   * already landed here" — see `write()`/`reconcileAfterFailure`.
   */
  private readonly keyVersion: Partial<Record<keyof FanState, number>> = {};
  /** Tracks which `keyVersion` was already published by an inbound confirmed-write echo. */
  private readonly notifiedVersion: Partial<Record<keyof FanState, number>> = {};
  private versionCounter = 0;

  /**
   * Last value the DEVICE was actually observed to hold for each key — fed only from
   * inbound updates (`applyUpdate`, i.e. the transport's onDps and the initial refresh),
   * never from an optimistic write. That distinction is the whole point: a failed write's
   * own pre-write snapshot can contain a value from an earlier write that never reached
   * the fan, so restoring it publishes a state the hardware never held.
   */
  private readonly lastConfirmed: Partial<FanState> = {};

  private readonly listeners = new Set<StateChangeListener>();
  private readonly speedStepListeners = new Set<(step: number) => void>();
  private readonly logLabel: string;
  private initialRefresh?: Promise<void>;
  private detachDps?: () => void;
  private started = false;
  private stopped = false;

  constructor(
    device: Pick<VentairDevice, 'name'>,
    private readonly transport: TuyaDevice,
    private readonly log: Pick<Logging, 'debug' | 'warn'>,
  ) {
    this.logLabel = sanitizeLogLabel(device.name);
    this.detachDps = this.transport.onDps(dps => this.applyUpdate(dps));
    this.transport.onConnected(() => {
      if (this.stopped) {
        return;
      }
      const p = this.refresh();
      this.initialRefresh ??= p;
    });
    this.transport.onDisconnected(() => {
      if (this.stopped) {
        return;
      }
      this.log.debug(`[${this.logLabel}] disconnected`);
    });
  }

  get connected(): boolean {
    return this.transport.connected;
  }

  /**
   * Begin owning the Fan's Transport session. Connects the transport when offline,
   * or triggers the initial datapoint refresh immediately if already connected.
   */
  start(): void {
    if (this.started || this.stopped) {
      return;
    }
    this.started = true;
    if (this.transport.connected) {
      const p = this.refresh();
      this.initialRefresh ??= p;
      return;
    }
    void this.transport.connect().catch(error => {
      this.log.debug(`[${this.logLabel}] connect failed:`, error instanceof Error ? error.message : error);
    });
  }

  /**
   * Detach transport listeners and disconnect the Fan's Transport session.
   */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.detachDps?.();
    this.detachDps = undefined;
    this.listeners.clear();
    this.speedStepListeners.clear();
    this.transport.disconnect();
  }

  /**
   * Seed the initial speed step from persisted accessory context (`1..5`) when no
   * speed step has been learned yet. Invalid or out-of-range values are ignored.
   */
  seedSpeedStep(step: unknown): void {
    if (typeof step === 'number' && Number.isInteger(step) && step >= 1 && step <= MAX_SPEED_STEP && this.state.speedStep === 0) {
      this.state.speedStep = step;
    }
  }

  onChange(listener: StateChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onSpeedStepRemembered(listener: (step: number) => void): () => void {
    this.speedStepListeners.add(listener);
    return () => {
      this.speedStepListeners.delete(listener);
    };
  }

  async setPower(on: boolean): Promise<void> {
    if (!on) {
      await this.write({ power: false });
      return;
    }
    if (this.initialRefresh) {
      await this.initialRefresh;
    }
    // Coming on from a standstill needs a speed, or the fan turns on and does nothing.
    const speedStep = this.state.speedStep > 0 ? this.state.speedStep : 1;
    await this.write({ power: true, speedStep });
  }

  async setSpeedPercent(percent: number): Promise<void> {
    const step = percentToStep(percent);
    if (step === 0) {
      await this.write({ power: false });
      return;
    }
    await this.write({ power: true, speedStep: step });
  }

  async setDirection(direction: FanDirection): Promise<void> {
    await this.write({ direction });
  }

  async setSleepMode(sleep: boolean): Promise<void> {
    await this.write({ mode: sleep ? MODE_SLEEP : MODE_NORMAL });
  }

  async setLightPower(lightPower: boolean): Promise<void> {
    await this.write({ lightPower });
  }

  async setLightBrightness(lightBrightness: number): Promise<void> {
    await this.write({ lightBrightness });
  }

  async setLight(lightPower: boolean, lightBrightness: number): Promise<void> {
    await this.write({ lightPower, lightBrightness });
  }

  /**
   * Optimistic local update, one `set()` call per datapoint. Rolled back on failure —
   * but only for keys this write still "owns" (nothing newer has touched them since):
   * two concurrent writes can be in flight together (e.g. a queued speed change and an
   * unrelated direction change), and if the OLDER one fails after the NEWER one has
   * already applied its own optimistic state and entered the queue, blindly restoring
   * this write's snapshot would stomp the newer command's value even though the newer
   * write is going to succeed. See `reconcileAfterFailure` for the version-gated rollback.
   */
  private async write(patch: Partial<FanState>): Promise<void> {
    const version = ++this.versionCounter;
    (Object.keys(patch) as (keyof FanState)[]).forEach(key => {
      this.keyVersion[key] = version;
    });
    Object.assign(this.state, patch);
    try {
      await this.transport.set(toDps(patch));
    } catch (error) {
      await this.reconcileAfterFailure(patch, version);
      this.log.warn(`[${this.logLabel}] write failed:`, error instanceof Error ? error.message : error);
      throw error;
    }
    const unnotified: Partial<FanState> = {};
    for (const key of Object.keys(patch) as (keyof FanState)[]) {
      if (this.keyVersion[key] === version && this.notifiedVersion[key] !== version) {
        (unnotified as Record<keyof FanState, unknown>)[key] = patch[key];
      }
    }
    if (Object.keys(unnotified).length > 0) {
      // A non-matching inbound DP may have overwritten this.state while transport.set() was
      // waiting for readback confirmation. Re-apply only keys still owned by this version
      // before notifying so state and patch never diverge across HAP and Matter adapters.
      Object.assign(this.state, unnotified);
      this.recordSpeedStep(unnotified.speedStep);
      this.notify(unnotified);
    }
  }

  /**
   * A failed write leaves the true device state ambiguous for the keys it touched — the
   * transport may have partially applied the patch before failing. Reconciling a key is
   * only safe while nothing newer has touched it, and ownership can change at ANY await,
   * including the authoritative read below — so it is rechecked immediately before every
   * assignment, not just once up front. Order of preference per key: the authoritative
   * device read, then the last value the device was actually seen to hold
   * (`lastConfirmed`), then nothing at all. Never this write's own optimistic snapshot:
   * under overlapping writes that snapshot can hold a superseded value the fan never
   * received, and publishing it invents a state that never existed.
   */
  private async reconcileAfterFailure(patch: Partial<FanState>, version: number): Promise<void> {
    const ownedKeys = (Object.keys(patch) as (keyof FanState)[]).filter(key => this.keyVersion[key] === version);
    if (ownedKeys.length === 0) {
      return; // every key this write touched has since been superseded by a newer write
    }
    let authoritative: Partial<FanState> = {};
    try {
      authoritative = toFanState(await this.transport.get());
    } catch {
      // Device unreachable too — fall back to the last confirmed device value.
    }
    const reconciled = {} as Partial<FanState>;
    ownedKeys.forEach(key => {
      if (this.keyVersion[key] !== version) {
        return; // a newer write claimed this key while the read above was in flight
      }
      const source = key in authoritative ? authoritative : this.lastConfirmed;
      if (!(key in source)) {
        return; // nothing the device ever confirmed — leave callers showing what they have
      }
      const value = (source as Record<keyof FanState, unknown>)[key];
      if (key === 'speedStep' && typeof value === 'number' && value <= 0 && this.state.speedStep > 0) {
        return;
      }
      (this.state as Record<keyof FanState, unknown>)[key] = value;
      (reconciled as Record<keyof FanState, unknown>)[key] = value;
    });
    if (Object.keys(reconciled).length > 0) {
      this.notify(reconciled);
    }
  }

  private async refresh(): Promise<void> {
    try {
      const dps = await this.transport.get();
      if (this.stopped) {
        return;
      }
      this.applyUpdate(dps);
    } catch (error) {
      if (!this.stopped) {
        this.log.debug(`[${this.logLabel}] initial refresh failed:`, error instanceof Error ? error.message : error);
      }
    }
  }

  private applyUpdate(dps: Record<string, DpValue>): void {
    const patch = toFanState(dps);
    if (Object.keys(patch).length === 0) {
      return;
    }
    // Inbound only: this is the device telling us what it holds, which is exactly what
    // a failed write's reconciliation may need to fall back on.
    Object.assign(this.lastConfirmed, patch);
    // Do not let a device report of step 0 replace a positive remembered speed step.
    if (patch.speedStep !== undefined && patch.speedStep <= 0 && this.state.speedStep > 0) {
      delete patch.speedStep;
    }
    if (Object.keys(patch).length === 0) {
      return;
    }
    for (const key of Object.keys(patch) as (keyof FanState)[]) {
      if (this.keyVersion[key] !== undefined && this.state[key] === patch[key]) {
        this.notifiedVersion[key] = this.keyVersion[key];
      }
    }
    Object.assign(this.state, patch);
    this.recordSpeedStep(patch.speedStep);
    // Debug, not info — eight fans pushing state at info level floods the log.
    this.log.debug(`[${this.logLabel}] update:`, JSON.stringify(patch));
    this.notify(patch);
  }

  private recordSpeedStep(step: number | undefined): void {
    if (typeof step !== 'number' || !Number.isInteger(step) || step < 1 || step > MAX_SPEED_STEP) {
      return;
    }
    for (const listener of this.speedStepListeners) {
      try {
        listener(step);
      } catch (error) {
        this.log.debug(
          `[${this.logLabel}] speedStep listener threw:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  private notify(patch: Partial<FanState>): void {
    for (const listener of this.listeners) {
      try {
        listener(patch, this.state);
      } catch (error) {
        this.log.debug(
          `[${this.logLabel}] state listener threw:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }
}
