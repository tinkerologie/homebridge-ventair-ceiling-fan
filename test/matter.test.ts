import { describe, expect, it, vi } from 'vitest';

import { CeilingFanAccessory } from '../src/accessory.js';
import type { VentairDevice } from '../src/config.js';
import { DP, type FanState, MODE_NORMAL, MODE_SLEEP } from '../src/dps.js';
import {
  buildMatterAccessory,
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

const defaultState: FanState = {
  power: false,
  mode: MODE_NORMAL,
  speedStep: 0,
  direction: 'forward',
  lightPower: false,
  lightBrightness: 100,
};

describe('Matter descriptor and level conversion', () => {
  it('derives a deterministic Matter UUID distinct from the raw device id', () => {
    const uuid1 = matterUuid(baseDevice.id);
    const uuid2 = matterUuid(baseDevice.id);
    expect(uuid1).toBe(uuid2);
    expect(uuid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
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

  it('builds a Fan accessory with no parts when hasLight and exposeModeSwitches are false', () => {
    const api = createFakeMatterApi();
    const acc = buildMatterAccessory(api, baseDevice, { ...defaultState, power: true, speedStep: 3 });

    expect(acc.UUID).toBe(matterUuid(baseDevice.id));
    expect(acc.deviceType).toBe(api.deviceTypes.Fan);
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

  it('includes composed DimmableLight and Sleep OnOffSwitch parts when enabled', () => {
    const api = createFakeMatterApi();
    const acc = buildMatterAccessory(
      api,
      { ...baseDevice, hasLight: true, exposeModeSwitches: true },
      { ...defaultState, mode: MODE_SLEEP, lightPower: true, lightBrightness: 100 },
    );

    expect(acc.parts).toHaveLength(2);
    const lightPart = acc.parts?.find(p => p.id === 'light');
    const sleepPart = acc.parts?.find(p => p.id === 'sleep');

    expect(lightPart?.deviceType).toBe(api.deviceTypes.DimmableLight);
    expect(lightPart?.clusters).toEqual({
      onOff: { onOff: true },
      levelControl: { currentLevel: 254, minLevel: 1, maxLevel: 254 },
    });

    expect(sleepPart?.deviceType).toBe(api.deviceTypes.OnOffSwitch);
    expect(sleepPart?.clusters).toEqual({
      onOff: { onOff: true },
    });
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
});
