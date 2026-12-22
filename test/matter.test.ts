import { describe, expect, it, vi } from 'vitest';

import { CeilingFanAccessory } from '../src/accessory.js';
import type { VentairDevice } from '../src/config.js';
import { DP } from '../src/dps.js';
import {
  MatterFanBridge,
  matterLevelToPercent,
  matterUuid,
  percentToMatterLevel,
} from '../src/matter.js';
import { FanStateManager } from '../src/state.js';
import {
  createFakeMatterApi,
  createHomebridgeHost,
  createMatterHandlerContext,
  createTestLogger,
  FakeTuyaDevice,
} from './helpers/index.js';

const baseDevice: VentairDevice = {
  id: 'a'.repeat(20),
  key: 'k'.repeat(16),
  name: 'Bedroom Fan',
  hasLight: false,
  exposeModeSwitches: false,
  version: '3.3',
};

describe('Matter descriptor and level conversion', () => {
  it('derives the stable SHA-1 Matter UUID unchanged (ADR-0001)', () => {
    const uuid1 = matterUuid(baseDevice.id);
    const uuid2 = matterUuid(baseDevice.id);
    expect(uuid1).toBe('fd70944f-9307-0ae7-b39d-963d08e72f23');
    expect(uuid2).toBe(uuid1);
    expect(matterUuid('b'.repeat(20))).not.toBe(uuid1);
  });

  it('maps brightness percentages to Matter LevelControl 1..254 and back without out-of-range values', () => {
    expect(percentToMatterLevel(0)).toBe(1);
    expect(percentToMatterLevel(1)).toBe(1);
    expect(percentToMatterLevel(100)).toBe(254);
    expect(matterLevelToPercent(1)).toBe(1);
    expect(matterLevelToPercent(254)).toBe(100);
    expect(matterLevelToPercent(0)).toBe(0);
  });

  it('builds a plain Fan accessory with no parts and no unsupported features when extras are disabled', () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const stateManager = new FanStateManager(baseDevice, transport, log);
    transport.emitDps({ [DP.power]: true, [DP.speed]: 3 });
    const bridge = new MatterFanBridge(api, baseDevice, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    expect(acc.UUID).toBe(matterUuid(baseDevice.id));
    expect(acc.deviceType).toBe(api.deviceTypes.Fan);
    expect(acc.features).toBeUndefined();
    expect(acc.clusters).toEqual({
      onOff: { onOff: true },
      fanControl: {
        fanMode: 2, // Medium
        fanModeSequence: 0, // OffLowMedHigh
        percentCurrent: 60,
        percentSetting: 60,
      },
    });
    expect(acc.parts).toBeUndefined();
  });

  it('includes composed DimmableLight and Sleep OnOffOutlet parts when enabled (ADR-0002)', () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const device = { ...baseDevice, hasLight: true, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    transport.emitDps({ [DP.mode]: 'Sleep', [DP.lightPower]: true, [DP.lightBrightness]: 100 });
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    expect(acc.parts).toHaveLength(2);
    const lightPart = acc.parts?.find(p => p.id === 'light');
    const sleepPart = acc.parts?.find(p => p.id === 'sleep');

    expect(lightPart?.deviceType).toBe(api.deviceTypes.DimmableLight);
    expect(lightPart?.clusters).toEqual({
      onOff: { onOff: true },
      levelControl: { currentLevel: 254, minLevel: 1, maxLevel: 254 },
    });

    expect(sleepPart?.deviceType).toBe(api.deviceTypes.OnOffOutlet);
    expect(sleepPart?.clusters).toEqual({
      onOff: { onOff: true },
    });
  });

  it('omits the Sleep part when OnOffOutlet is unavailable instead of falling back to OnOffSwitch', () => {
    const api = createFakeMatterApi(new Map(), {
      deviceTypes: {
        Fan: { name: 'Fan', code: 0x002b },
        DimmableLight: { name: 'DimmableLight', code: 0x0101 },
        OnOffSwitch: { name: 'OnOffSwitch', code: 0x0103 },
      },
    });
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const device = { ...baseDevice, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    expect(acc.parts).toBeUndefined();
  });
});

describe('MatterFanBridge and shared FanStateManager', () => {
  const ctx = createMatterHandlerContext();

  it('routes fan, light, and sleep commands through FanStateManager and pushes state to Matter', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    const log = createTestLogger();
    const device = { ...baseDevice, hasLight: true, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    await acc.handlers?.fanControl?.percentSettingChange?.({ percentSetting: 80, oldPercentSetting: 0 }, ctx);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(4);
    expect(api.updateAccessoryState).toHaveBeenCalledWith(
      bridge.uuid,
      'fanControl',
      expect.objectContaining({ fanMode: 3, percentCurrent: 80, percentSetting: 80 }),
    );

    await acc.handlers?.fanControl?.fanModeChange?.({
      fanMode: api.types.FanControl.FanMode.Low,
      oldFanMode: api.types.FanControl.FanMode.High,
    }, ctx);
    expect(transport.state[DP.speed]).toBe(1);

    const lightPart = acc.parts?.find(p => p.id === 'light');
    await lightPart?.handlers?.onOff?.on?.({}, ctx);
    expect(transport.state[DP.lightPower]).toBe(true);
    expect(api.updateAccessoryState).toHaveBeenCalledWith(
      bridge.uuid,
      'onOff',
      { onOff: true },
      'light',
    );

    await lightPart?.handlers?.levelControl?.moveToLevel?.({
      level: 254,
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.state[DP.lightBrightness]).toBe(100);

    await lightPart?.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: 1,
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.state[DP.lightPower]).toBe(false);

    await lightPart?.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: percentToMatterLevel(50),
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.state[DP.lightBrightness]).toBe(50);
    expect(transport.state[DP.lightPower]).toBe(true);

    const sleepPart = acc.parts?.find(p => p.id === 'sleep');
    await sleepPart?.handlers?.onOff?.on?.({}, ctx);
    expect(transport.state[DP.mode]).toBe('Sleep');
    expect(api.updateAccessoryState).toHaveBeenCalledWith(
      bridge.uuid,
      'onOff',
      { onOff: true },
      'sleep',
    );
  });

  it('rolls back optimistic state, pushes the reconciled state to Matter, and rethrows when a Matter write fails', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    const log = createTestLogger();
    const stateManager = new FanStateManager(baseDevice, transport, log);
    const bridge = new MatterFanBridge(api, baseDevice, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    transport.emitDps({ [DP.power]: false, [DP.speed]: 2 });
    api.updateAccessoryState.mockClear();

    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('device unreachable'));

    await expect(acc.handlers?.onOff?.on?.({}, ctx)).rejects.toThrow('device unreachable');
    expect(stateManager.state.power).toBe(false);
    expect(api.updateAccessoryState).toHaveBeenCalledWith(
      bridge.uuid,
      'onOff',
      { onOff: false },
    );
  });

  it('keeps HAP and Matter in lockstep through a single FanStateManager with no state divergence', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    const transport = new FakeTuyaDevice();
    await transport.connect();

    const fixture = host.createAccessory(baseDevice.name, host.api.hap.uuid.generate(baseDevice.id));
    const stateManager = new FanStateManager(baseDevice, transport, host.log);
    new CeilingFanAccessory(host.platform, fixture.accessory, baseDevice, stateManager);
    const matterBridge = new MatterFanBridge(matter, baseDevice, stateManager, host.log);
    matterBridge.attach();
    const matterAcc = matterBridge.buildAccessory();

    const fanService = fixture.getService(host.Service.Fanv2)!;
    const speedChar = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;

    // A Matter speed change immediately updates HAP's state and characteristic push:
    await matterAcc.handlers?.fanControl?.percentSettingChange?.({ percentSetting: 60, oldPercentSetting: 0 }, ctx);
    expect(speedChar.triggerGet()).toBe(60);
    expect(fanService.updateCharacteristic).toHaveBeenCalledWith(host.Characteristic.RotationSpeed, 60);

    // And a HAP speed change immediately pushes to Matter:
    matter.updateAccessoryState.mockClear();
    await speedChar.triggerSet(100);
    expect(matter.updateAccessoryState).toHaveBeenCalledWith(
      matterBridge.uuid,
      'fanControl',
      expect.objectContaining({ percentCurrent: 100, percentSetting: 100 }),
    );
  });

  it('subscribes to FanStateManager changes only after attach() and stops pushing after detach()', () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const stateManager = new FanStateManager(baseDevice, transport, log);
    const bridge = new MatterFanBridge(api, baseDevice, stateManager, log);

    // Before attach(): early state events must not push to an unregistered endpoint.
    transport.emitDps({ [DP.power]: true, [DP.speed]: 2 });
    expect(api.updateAccessoryState).not.toHaveBeenCalled();

    // After attach() (idempotent): state events push to Matter.
    bridge.attach();
    bridge.attach();
    transport.emitDps({ [DP.speed]: 4 });
    expect(api.updateAccessoryState).toHaveBeenCalledWith(
      bridge.uuid,
      'fanControl',
      expect.objectContaining({ percentCurrent: 80, percentSetting: 80 }),
    );

    // After detach() (idempotent): no further pushes reach Matter.
    api.updateAccessoryState.mockClear();
    bridge.detach();
    bridge.detach();
    transport.emitDps({ [DP.power]: false });
    expect(api.updateAccessoryState).not.toHaveBeenCalled();
  });

  it('filters Matter state pushes by changed patch fields, keeps onOff+fanControl synced, and ignores direction', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const device = { ...baseDevice, hasLight: true, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();

    // HAP-only rotation direction update: zero Matter cluster pushes.
    transport.emitDps({ [DP.direction]: 'reverse' });
    expect(api.updateAccessoryState).not.toHaveBeenCalled();

    // Power-only update: pushes BOTH onOff and fanControl together (ADR-0002), nothing else.
    transport.emitDps({ [DP.power]: true });
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }],
      [bridge.uuid, 'fanControl', { fanMode: 0, fanModeSequence: 0, percentCurrent: 0, percentSetting: 0 }],
    ]);

    // Speed-only update: pushes BOTH onOff and fanControl together, nothing else.
    api.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.speed]: 3 });
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }],
      [bridge.uuid, 'fanControl', { fanMode: 2, fanModeSequence: 0, percentCurrent: 60, percentSetting: 60 }],
    ]);

    // Light power-only update: pushes ONLY light.onOff.
    api.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.lightPower]: true });
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }, 'light'],
    ]);

    // Light brightness-only update: pushes ONLY light.levelControl.
    api.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.lightBrightness]: 50 });
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'levelControl', { currentLevel: percentToMatterLevel(50), minLevel: 1, maxLevel: 254 }, 'light'],
    ]);

    // Mode-only update (Sleep, then Eco): pushes ONLY sleep.onOff.
    api.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.mode]: 'Sleep' });
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }, 'sleep'],
    ]);

    api.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.mode]: 'eco' });
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: false }, 'sleep'],
    ]);

    // Explicit pushState() with no patch pushes every enabled cluster once.
    api.updateAccessoryState.mockClear();
    await bridge.pushState();
    expect(api.updateAccessoryState).toHaveBeenCalledTimes(5);
  });

  it('pushes only affected clusters once per command with echoOnSet enabled (no triple-push burst)', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    const log = createTestLogger();
    const device = { ...baseDevice, hasLight: true, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    // Fan speed change: exactly 1 onOff + 1 fanControl push (never 2x or 3x, never light/sleep).
    await acc.handlers?.fanControl?.percentSettingChange?.({ percentSetting: 60, oldPercentSetting: 0 }, ctx);
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }],
      [bridge.uuid, 'fanControl', { fanMode: 2, fanModeSequence: 0, percentCurrent: 60, percentSetting: 60 }],
    ]);

    // Sleep toggle: exactly 1 sleep.onOff push.
    api.updateAccessoryState.mockClear();
    const sleepPart = acc.parts?.find(p => p.id === 'sleep');
    await sleepPart?.handlers?.onOff?.on?.({}, ctx);
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }, 'sleep'],
    ]);

    // Light power toggle: exactly 1 light.onOff push.
    api.updateAccessoryState.mockClear();
    const lightPart = acc.parts?.find(p => p.id === 'light');
    await lightPart?.handlers?.onOff?.on?.({}, ctx);
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }, 'light'],
    ]);
  });

  it('logs debug details and does not throw when updateAccessoryState rejects', async () => {
    const api = createFakeMatterApi();
    api.updateAccessoryState.mockRejectedValueOnce(new Error('endpoint busy'));
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const stateManager = new FanStateManager(baseDevice, transport, log);
    const bridge = new MatterFanBridge(api, baseDevice, stateManager, log);

    await expect(bridge.pushState({ power: true })).resolves.toBeUndefined();
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining('[Bedroom Fan] Matter state push failed for onOff:'),
      'endpoint busy',
    );
  });

  it('performs moveToLevelWithOnOff atomically above minLevel and turns off at minLevel', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    const log = createTestLogger();
    const device = { ...baseDevice, hasLight: true, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();
    const lightPart = acc.parts?.find(p => p.id === 'light');

    // Above minLevel: single atomic write setting both lightPower and lightBrightness.
    await lightPart?.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: percentToMatterLevel(50),
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.writes).toEqual([{ [DP.lightPower]: true, [DP.lightBrightness]: 50 }]);
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: true }, 'light'],
      [bridge.uuid, 'levelControl', { currentLevel: percentToMatterLevel(50), minLevel: 1, maxLevel: 254 }, 'light'],
    ]);

    // At minLevel (1): single write turning light off.
    transport.writes.length = 0;
    api.updateAccessoryState.mockClear();
    await lightPart?.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: 1,
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.writes).toEqual([{ [DP.lightPower]: false }]);
    expect(api.updateAccessoryState.mock.calls).toEqual([
      [bridge.uuid, 'onOff', { onOff: false }, 'light'],
    ]);

    // Below minLevel (0): single write turning light off.
    transport.writes.length = 0;
    await lightPart?.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: 0,
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.writes).toEqual([{ [DP.lightPower]: false }]);
  });

  it('handles every FanMode and percentSetting edge case (Off/Low/Medium/High/On/Auto/Smart, null/undefined/0)', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    const log = createTestLogger();
    const device = { ...baseDevice, hasLight: true, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();
    const FanMode = api.types.FanControl.FanMode;

    // Medium -> step 3 (60%)
    await acc.handlers?.fanControl?.fanModeChange?.({ fanMode: FanMode.Medium, oldFanMode: FanMode.Off }, ctx);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(3);

    // High -> step 5 (100%)
    await acc.handlers?.fanControl?.fanModeChange?.({ fanMode: FanMode.High, oldFanMode: FanMode.Medium }, ctx);
    expect(transport.state[DP.speed]).toBe(5);

    // Low -> step 1 (20%)
    await acc.handlers?.fanControl?.fanModeChange?.({ fanMode: FanMode.Low, oldFanMode: FanMode.High }, ctx);
    expect(transport.state[DP.speed]).toBe(1);

    // Off -> power false (remembers speed step 1)
    await acc.handlers?.fanControl?.fanModeChange?.({ fanMode: FanMode.Off, oldFanMode: FanMode.Low }, ctx);
    expect(transport.state[DP.power]).toBe(false);

    // Remember speed step 4, turn off, then On / Auto / Smart resume power at remembered speed step 4
    await acc.handlers?.fanControl?.percentSettingChange?.({ percentSetting: 80, oldPercentSetting: 0 }, ctx);
    await acc.handlers?.fanControl?.percentSettingChange?.({ percentSetting: 0, oldPercentSetting: 80 }, ctx);
    expect(transport.state[DP.power]).toBe(false);

    for (const mode of [FanMode.On, FanMode.Auto, FanMode.Smart]) {
      await acc.handlers?.fanControl?.fanModeChange?.({ fanMode: mode, oldFanMode: FanMode.Off }, ctx);
      expect(transport.state[DP.power]).toBe(true);
      expect(transport.state[DP.speed]).toBe(4);
      await acc.handlers?.onOff?.off?.({}, ctx);
      expect(transport.state[DP.power]).toBe(false);
    }

    // null and undefined percentSetting are ignored without touching transport
    transport.writes.length = 0;
    await acc.handlers?.fanControl?.percentSettingChange?.({ percentSetting: null, oldPercentSetting: 0 }, ctx);
    await acc.handlers?.fanControl?.percentSettingChange?.({
      percentSetting: undefined as unknown as null,
      oldPercentSetting: 0,
    }, ctx);
    expect(transport.writes).toEqual([]);

    // Sleep off writes Normal, light off writes lightPower false
    const sleepPart = acc.parts?.find(p => p.id === 'sleep');
    await sleepPart?.handlers?.onOff?.off?.({}, ctx);
    expect(transport.state[DP.mode]).toBe('Normal');

    const lightPart = acc.parts?.find(p => p.id === 'light');
    await lightPart?.handlers?.onOff?.off?.({}, ctx);
    expect(transport.state[DP.lightPower]).toBe(false);
  });

  it('falls back safely when matterApi.types and matterApi.clusterNames are absent', async () => {
    const api = createFakeMatterApi(new Map(), { types: undefined, clusterNames: undefined });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    const log = createTestLogger();
    const stateManager = new FanStateManager(baseDevice, transport, log);
    const bridge = new MatterFanBridge(api, baseDevice, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    await acc.handlers?.fanControl?.fanModeChange?.({ fanMode: 2, oldFanMode: 0 }, ctx);
    expect(transport.state[DP.speed]).toBe(3);
    expect(api.updateAccessoryState).toHaveBeenCalledWith(
      bridge.uuid,
      'fanControl',
      { fanMode: 2, fanModeSequence: 0, percentCurrent: 60, percentSetting: 60 },
    );
  });

  it('throws Matter InvalidInState status error when disconnected and Failure status error on write errors', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const stateManager = new FanStateManager(baseDevice, transport, log);
    const bridge = new MatterFanBridge(api, baseDevice, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    // Disconnected upfront -> InvalidInState (Status 203) without writing to transport.
    await expect(acc.handlers?.onOff?.on?.({}, ctx)).rejects.toBeInstanceOf(api.status.InvalidInState);
    expect(transport.writes).toEqual([]);
    expect(stateManager.state.power).toBe(false);

    // Connected, transport write fails while still connected -> Failure (Status 1).
    await transport.connect();
    transport.emitDps({ [DP.power]: false, [DP.speed]: 2 });
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('readback mismatch'));
    const failureErr: unknown = await Promise.resolve(acc.handlers?.onOff?.on?.({}, ctx)).catch((e: unknown) => e);
    expect(failureErr).toBeInstanceOf(api.status.Failure);
    expect((failureErr as Error).message).toBe('readback mismatch');
    expect(api.status.isMatterProtocolError(failureErr)).toBe(true);

    // Connected when command starts, disconnects mid-write -> InvalidInState (Status 203).
    vi.spyOn(transport, 'set').mockImplementationOnce(async () => {
      transport.disconnect();
      throw new Error('socket closed');
    });
    const disconnectedErr: unknown = await Promise.resolve(acc.handlers?.onOff?.on?.({}, ctx)).catch((e: unknown) => e);
    expect(disconnectedErr).toBeInstanceOf(api.status.InvalidInState);
    expect((disconnectedErr as Error).message).toBe('socket closed');

    // Already-typed MatterProtocolError passes through without re-wrapping.
    await transport.connect();
    const busyErr = new api.status.Busy('fan busy');
    vi.spyOn(transport, 'set').mockRejectedValueOnce(busyErr);
    await expect(acc.handlers?.onOff?.on?.({}, ctx)).rejects.toBe(busyErr);
  });

  it('falls back safely to plain Error when matterApi.status is absent', async () => {
    const api = createFakeMatterApi(new Map(), { status: undefined });
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const stateManager = new FanStateManager(baseDevice, transport, log);
    const bridge = new MatterFanBridge(api, baseDevice, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();

    await expect(acc.handlers?.onOff?.on?.({}, ctx)).rejects.toThrow('[Bedroom Fan] fan is disconnected');

    await transport.connect();
    const rootCause = new Error('transport boom');
    vi.spyOn(transport, 'set').mockRejectedValueOnce(rootCause);
    await expect(acc.handlers?.onOff?.on?.({}, ctx)).rejects.toBe(rootCause);
  });

  it('ignores non-finite and NaN percentSetting and light level inputs without writing to transport', async () => {
    const api = createFakeMatterApi();
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    const log = createTestLogger();
    const device = { ...baseDevice, hasLight: true, exposeModeSwitches: true };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(api, device, stateManager, log);
    bridge.attach();
    const acc = bridge.buildAccessory();
    const lightPart = acc.parts?.find(p => p.id === 'light');

    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await acc.handlers?.fanControl?.percentSettingChange?.(
        { percentSetting: invalid, oldPercentSetting: 0 },
        ctx,
      );
      await lightPart?.handlers?.levelControl?.moveToLevel?.(
        { level: invalid, transitionTime: null, optionsMask: {}, optionsOverride: {} },
        ctx,
      );
      await lightPart?.handlers?.levelControl?.moveToLevelWithOnOff?.(
        { level: invalid, transitionTime: null, optionsMask: {}, optionsOverride: {} },
        ctx,
      );
    }

    expect(transport.writes).toEqual([]);
    expect(stateManager.state.speedStep).toBe(0);
    expect(stateManager.state.lightBrightness).toBe(100);
    expect(stateManager.state.lightPower).toBe(false);
  });
});
