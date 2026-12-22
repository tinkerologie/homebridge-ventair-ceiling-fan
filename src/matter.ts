import { createHash } from 'node:crypto';
import type { Logging, MatterAccessory, MatterAPI } from 'homebridge';

import type { VentairDevice } from './config.js';
import { type FanState, MODE_SLEEP, stepToPercent } from './dps.js';
import { sanitizeLogLabel } from './log.js';
import { DEVICE_MANUFACTURER, DEVICE_MODEL, PLUGIN_VERSION } from './settings.js';
import type { FanStateManager } from './state.js';

type MatterAccessoryPart = NonNullable<MatterAccessory['parts']>[number];

/**
 * Fallback Matter `FanControl.FanMode`/`FanModeSequence` enum values (see @matter/types),
 * used only when `matterApi.types` isn't available — e.g. in unit tests or minimal mocks.
 * On a real bridge, `matterApi.types` is preferred so this plugin tracks whatever matter.js
 * version Homebridge is running rather than hardcoding numbers that could drift.
 *
 * `OffLowMedHigh` is the only sequence used: these fans have 5 discrete speeds and no
 * auto/smart mode, so any `...Auto` sequence would misrepresent the device.
 */
const FALLBACK_FAN_MODE = { Off: 0, Low: 1, Medium: 2, High: 3 } as const;
const FALLBACK_FAN_MODE_SEQUENCE_OFF_LOW_MED_HIGH = 0;

const MATTER_MIN_LIGHT_LEVEL = 1;
const MATTER_MAX_LIGHT_LEVEL = 254;

/**
 * Convert a 0-100% brightness value to Matter's lighting `LevelControl` range (1-254).
 * Matter's `Lighting` feature requires `minLevel: 1` and `maxLevel: 254`.
 */
export function percentToMatterLevel(percent: number): number {
  const clamped = Math.min(100, Math.max(0, percent));
  if (clamped <= 1) {
    return MATTER_MIN_LIGHT_LEVEL;
  }
  return Math.min(
    MATTER_MAX_LIGHT_LEVEL,
    Math.max(MATTER_MIN_LIGHT_LEVEL, Math.round(((clamped - 1) / 99) * (MATTER_MAX_LIGHT_LEVEL - MATTER_MIN_LIGHT_LEVEL)) + MATTER_MIN_LIGHT_LEVEL),
  );
}

/**
 * Convert a Matter `LevelControl` level (1-254) back to 0-100% brightness.
 */
export function matterLevelToPercent(level: number): number {
  if (level <= 0) {
    return 0;
  }
  const clamped = Math.min(MATTER_MAX_LIGHT_LEVEL, Math.max(MATTER_MIN_LIGHT_LEVEL, level));
  return Math.round(((clamped - MATTER_MIN_LIGHT_LEVEL) / (MATTER_MAX_LIGHT_LEVEL - MATTER_MIN_LIGHT_LEVEL)) * 99) + 1;
}

/**
 * Deterministic UUID for the Matter twin of a Fan (ADR-0001). Seeded with a `matter:`
 * prefix so it can never collide with the HAP UUID, which Homebridge derives from the
 * bare device id. Kept unchanged across Homebridge 2.x to preserve existing pairings.
 */
export function matterUuid(deviceId: string): string {
  const hash = createHash('sha1').update(`matter:${deviceId}`).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

/**
 * Matter Protocol Adapter for one ceiling fan. Consumes the shared `FanStateManager`
 * rather than owning any state, versioning, or rollback logic of its own — eliminating the
 * duplicate optimistic-state path that previously caused HAP/Matter state divergence.
 *
 * Capabilities and device types follow ADR-0002: plain `Fan` (`onOff` + `fanControl`),
 * optional composed `DimmableLight`, and optional composed `OnOffOutlet` Sleep part.
 */
export class MatterFanBridge {
  readonly uuid: string;
  private readonly logLabel: string;
  private detachState?: () => void;

  constructor(
    private readonly matterApi: MatterAPI,
    private readonly device: VentairDevice,
    private readonly stateManager: FanStateManager,
    private readonly log: Pick<Logging, 'debug' | 'warn'>,
  ) {
    this.uuid = matterUuid(device.id);
    this.logLabel = sanitizeLogLabel(device.name);
  }

  private get lightDeviceType() {
    return this.device.hasLight ? this.matterApi.deviceTypes.DimmableLight : undefined;
  }

  private get sleepDeviceType() {
    return this.device.exposeModeSwitches ? this.matterApi.deviceTypes.OnOffOutlet : undefined;
  }

  private get fanModeEnum() {
    return this.matterApi.types?.FanControl?.FanMode ?? FALLBACK_FAN_MODE;
  }

  private get fanModeSequence(): number {
    return this.matterApi.types?.FanControl?.FanModeSequence?.OffLowMedHigh ?? FALLBACK_FAN_MODE_SEQUENCE_OFF_LOW_MED_HIGH;
  }

  private get onOffCluster(): string {
    return this.matterApi.clusterNames?.OnOff ?? 'onOff';
  }

  private get fanControlCluster(): string {
    return this.matterApi.clusterNames?.FanControl ?? 'fanControl';
  }

  private get levelControlCluster(): string {
    return this.matterApi.clusterNames?.LevelControl ?? 'levelControl';
  }

  private fanModeForStep(step: number): number {
    const mode = this.fanModeEnum;
    if (step <= 0) {
      return mode.Off;
    }
    if (step <= 2) {
      return mode.Low;
    }
    if (step === 3) {
      return mode.Medium;
    }
    return mode.High;
  }

  private fanClusters(state: Readonly<FanState>): { onOff: { onOff: boolean }; fanControl: Record<string, number> } {
    const speedCurrent = state.power ? state.speedStep : 0;
    const percentCurrent = state.power ? stepToPercent(state.speedStep) : 0;
    return {
      onOff: { onOff: state.power },
      fanControl: {
        fanMode: this.fanModeForStep(speedCurrent),
        fanModeSequence: this.fanModeSequence,
        percentCurrent,
        percentSetting: percentCurrent,
      },
    };
  }

  private lightClusters(
    state: Readonly<FanState>,
  ): { onOff: { onOff: boolean }; levelControl: { currentLevel: number; minLevel: number; maxLevel: number } } {
    return {
      onOff: { onOff: state.lightPower },
      levelControl: {
        currentLevel: percentToMatterLevel(state.lightBrightness),
        minLevel: MATTER_MIN_LIGHT_LEVEL,
        maxLevel: MATTER_MAX_LIGHT_LEVEL,
      },
    };
  }

  private sleepClusters(state: Readonly<FanState>): { onOff: { onOff: boolean } } {
    return {
      onOff: { onOff: state.mode === MODE_SLEEP },
    };
  }

  /** Subscribe to FanStateManager updates after Matter accessory registration resolves. */
  attach(): void {
    if (this.detachState) {
      return;
    }
    this.detachState = this.stateManager.onChange(patch => {
      void this.pushState(patch);
    });
  }

  /** Unsubscribe from FanStateManager updates on shutdown or teardown. */
  detach(): void {
    this.detachState?.();
    this.detachState = undefined;
  }

  /** The descriptor to pass to `matterApi.registerPlatformAccessories`. */
  buildAccessory(): MatterAccessory {
    const state = this.stateManager.state;
    const parts: MatterAccessoryPart[] = [];

    if (this.lightDeviceType) {
      parts.push({
        id: 'light',
        displayName: `${this.device.name} Light`,
        deviceType: this.lightDeviceType,
        clusters: this.lightClusters(state),
        handlers: {
          onOff: {
            on: () => this.runCommand(() => this.stateManager.setLightPower(true)),
            off: () => this.runCommand(() => this.stateManager.setLightPower(false)),
          },
          levelControl: {
            moveToLevel: ({ level }: { level: number }) => {
              if (typeof level !== 'number' || !Number.isFinite(level)) {
                return undefined;
              }
              return this.runCommand(() => this.stateManager.setLightBrightness(matterLevelToPercent(level)));
            },
            moveToLevelWithOnOff: ({ level }: { level: number }) => {
              if (typeof level !== 'number' || !Number.isFinite(level)) {
                return undefined;
              }
              if (level <= MATTER_MIN_LIGHT_LEVEL) {
                return this.runCommand(() => this.stateManager.setLightPower(false));
              }
              return this.runCommand(() => this.stateManager.setLight(true, matterLevelToPercent(level)));
            },
          },
        },
      });
    }

    if (this.sleepDeviceType) {
      parts.push({
        id: 'sleep',
        displayName: `${this.device.name} Sleep`,
        deviceType: this.sleepDeviceType,
        clusters: this.sleepClusters(state),
        handlers: {
          onOff: {
            on: () => this.runCommand(() => this.stateManager.setSleepMode(true)),
            off: () => this.runCommand(() => this.stateManager.setSleepMode(false)),
          },
        },
      });
    }

    return {
      UUID: this.uuid,
      displayName: this.device.name,
      deviceType: this.matterApi.deviceTypes.Fan,
      manufacturer: DEVICE_MANUFACTURER,
      model: DEVICE_MODEL,
      serialNumber: this.device.id,
      firmwareRevision: PLUGIN_VERSION,
      context: { device: this.device },
      clusters: this.fanClusters(state),
      ...(parts.length > 0 ? { parts } : {}),
      handlers: {
        onOff: {
          on: () => this.runCommand(() => this.stateManager.setPower(true)),
          off: () => this.runCommand(() => this.stateManager.setPower(false)),
        },
        fanControl: {
          percentSettingChange: ({ percentSetting }) => {
            if (typeof percentSetting === 'number' && Number.isFinite(percentSetting)) {
              return this.runCommand(() => this.stateManager.setSpeedPercent(percentSetting));
            }
            return undefined;
          },
          fanModeChange: ({ fanMode }) => {
            const mode = this.fanModeEnum;
            if (fanMode === mode.Off) {
              return this.runCommand(() => this.stateManager.setPower(false));
            }
            const step = fanMode === mode.Low ? 1 : fanMode === mode.Medium ? 3 : fanMode === mode.High ? 5 : undefined;
            if (step === undefined) {
              return this.runCommand(() => this.stateManager.setPower(true));
            }
            return this.runCommand(() => this.stateManager.setSpeedPercent(stepToPercent(step)));
          },
        },
      },
    };
  }

  private toMatterError(error: unknown): Error {
    const status = this.matterApi.status;
    if (status?.isMatterProtocolError?.(error)) {
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (!this.stateManager.connected && status?.InvalidInState) {
      return new status.InvalidInState(message);
    }
    if (status?.Failure) {
      return new status.Failure(message);
    }
    return error instanceof Error ? error : new Error(message);
  }

  private async runCommand(action: () => Promise<void>): Promise<void> {
    if (!this.stateManager.connected) {
      throw this.toMatterError(new Error(`[${this.logLabel}] fan is disconnected`));
    }
    try {
      await action();
    } catch (error) {
      throw this.toMatterError(error);
    }
  }

  async pushState(patch?: Partial<FanState>): Promise<void> {
    const state = this.stateManager.state;
    const updates: { label: string; promise: Promise<void> }[] = [];

    if (!patch || patch.power !== undefined || patch.speedStep !== undefined) {
      // Always push onOff and fanControl together (ADR-0002): Home Assistant treats
      // OnOff === false as mains-off even when FanControl reports a non-zero speed,
      // and Alexa/Google rely on synchronized power and speed clusters.
      const { onOff, fanControl } = this.fanClusters(state);
      updates.push(
        {
          label: 'onOff',
          promise: this.matterApi.updateAccessoryState(this.uuid, this.onOffCluster, onOff),
        },
        {
          label: 'fanControl',
          promise: this.matterApi.updateAccessoryState(this.uuid, this.fanControlCluster, fanControl),
        },
      );
    }

    if (this.lightDeviceType) {
      const pushLightPower = !patch || patch.lightPower !== undefined;
      const pushLightBrightness = !patch || patch.lightBrightness !== undefined;
      if (pushLightPower || pushLightBrightness) {
        const light = this.lightClusters(state);
        if (pushLightPower) {
          updates.push({
            label: 'light.onOff',
            promise: this.matterApi.updateAccessoryState(this.uuid, this.onOffCluster, light.onOff, 'light'),
          });
        }
        if (pushLightBrightness) {
          updates.push({
            label: 'light.levelControl',
            promise: this.matterApi.updateAccessoryState(this.uuid, this.levelControlCluster, light.levelControl, 'light'),
          });
        }
      }
    }

    if (this.sleepDeviceType && (!patch || patch.mode !== undefined)) {
      const sleep = this.sleepClusters(state);
      updates.push({
        label: 'sleep.onOff',
        promise: this.matterApi.updateAccessoryState(this.uuid, this.onOffCluster, sleep.onOff, 'sleep'),
      });
    }

    if (updates.length === 0) {
      return;
    }

    const results = await Promise.allSettled(updates.map(u => u.promise));
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        const error = result.reason;
        this.log.debug(
          `[${this.logLabel}] Matter state push failed for ${updates[i].label}:`,
          error instanceof Error ? error.message : error,
        );
      }
    });
  }
}
