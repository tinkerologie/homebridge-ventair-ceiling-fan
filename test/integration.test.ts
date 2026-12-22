import type { MatterAccessory } from 'homebridge';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DP } from '../src/dps.js';
import {
  createHomebridgeHost,
  FakeHapStatusError,
  type FakeMatterApi,
  type FakeTuyaDevice,
} from './helpers/index.js';

vi.mock('../src/tuya/discovery.js', () => ({
  discover: vi.fn().mockResolvedValue([]),
}));

// Only the Tuya network boundary is replaced — every plugin module (Platform,
// FanStateManager, CeilingFanAccessory, MatterFanBridge, config, dps) runs real code
// over a write-echo-faithful FakeTuyaDevice (`echoOnSet: true`).
vi.mock('../src/tuya/tuyapi.js', async () => {
  const { FakeTuyaDevice: BaseFakeTuyaDevice } = await import('./helpers/fake-tuya-device.js');
  return {
    TuyapiDevice: vi.fn(function () {
      const instance = new BaseFakeTuyaDevice({ echoOnSet: true });
      vi.spyOn(instance, 'connect');
      vi.spyOn(instance, 'disconnect');
      vi.spyOn(instance, 'set');
      vi.spyOn(instance, 'get');
      return instance;
    }),
  };
});

const { HomebridgeVentairCeilingFan } = await import('../src/platform.js');
const { matterUuid, percentToMatterLevel } = await import('../src/matter.js');
const { TuyapiDevice } = await import('../src/tuya/tuyapi.js');

const fullDevice = {
  id: 'bf00000000000000000a',
  key: 'k'.repeat(16),
  name: 'Living Room Fan',
  ip: '192.0.2.10',
  version: '3.3' as const,
  hasLight: true,
  exposeModeSwitches: true,
};

function cachedMatterAccessory(
  matter: FakeMatterApi,
  uuid: string,
  displayName: string,
  clusters: MatterAccessory['clusters'] = {},
): MatterAccessory {
  return {
    UUID: uuid,
    displayName,
    deviceType: matter.deviceTypes.Fan,
    manufacturer: 'Ventair',
    model: 'Skyfan DC',
    serialNumber: fullDevice.id,
    context: {},
    clusters,
  };
}

describe('dual-transport platform integration (real HAP + Matter + FanStateManager with echoOnSet)', () => {
  beforeEach(() => {
    vi.mocked(TuyapiDevice).mockClear();
  });

  it('keeps HAP and Matter in lockstep with zero duplicate push loops across commands, inbound DPs, and HAP-only direction', async () => {
    const host = createHomebridgeHost({ hapEnabled: true, matterEnabled: true });
    const matter = host.matter!;
    const platform = new HomebridgeVentairCeilingFan(
      host.log,
      { platform: 'VentairCeilingFan', devices: [fullDevice] },
      host.api,
    );

    await platform.discoverDevices();

    const hapUuid = host.api.hap.uuid.generate(fullDevice.id);
    const hapFixture = host.registeredHapAccessories.get(hapUuid)!;
    const matterAcc = host.registeredMatterAccessories.get(matterUuid(fullDevice.id))!;
    const transport = vi.mocked(TuyapiDevice).mock.results[0].value as FakeTuyaDevice;

    const fanService = hapFixture.getService(host.Service.Fanv2)!;
    const lightService = hapFixture.getService(host.Service.Lightbulb)!;
    const sleepService = hapFixture.getServiceById(host.Service.Switch, 'sleep')!;

    const activeChar = hapFixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!;
    const speedChar = hapFixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;
    const directionChar = hapFixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationDirection)!;
    const lightOnChar = hapFixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.On)!;
    const lightBrightnessChar = hapFixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.Brightness)!;
    const sleepOnChar = hapFixture.getCharacteristic(host.Service.Switch, host.Characteristic.On, 'sleep')!;

    const lightPart = matterAcc.parts!.find(p => p.id === 'light')!;
    const sleepPart = matterAcc.parts!.find(p => p.id === 'sleep')!;
    const ctx = host.matterContext;

    const clearPushes = () => {
      fanService.updateCharacteristic.mockClear();
      lightService.updateCharacteristic.mockClear();
      sleepService.updateCharacteristic.mockClear();
      matter.updateAccessoryState.mockClear();
      transport.writes.length = 0;
    };

    // Wait for initial connect/refresh before clearing spies.
    await vi.waitFor(() => expect(transport.connected).toBe(true));
    clearPushes();

    // 1. HAP RotationSpeed -> updates Transport, HAP, Remembered Speed, and Matter once each.
    await speedChar.triggerSet(60);
    expect(transport.writes).toEqual([{ [DP.power]: true, [DP.speed]: 3 }]);
    expect(hapFixture.context.lastSpeedStep).toBe(3);
    expect(fanService.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.Active, host.Characteristic.Active.ACTIVE],
      [host.Characteristic.RotationSpeed, 60],
    ]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: true }],
      [matterAcc.UUID, 'fanControl', { fanMode: 2, fanModeSequence: 0, percentCurrent: 60, percentSetting: 60 }],
    ]);

    // 2. HAP Light & Sleep commands -> push once to HAP and once to the matching Matter part.
    clearPushes();
    await lightOnChar.triggerSet(true);
    expect(transport.writes).toEqual([{ [DP.lightPower]: true }]);
    expect(lightService.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, true]]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: true }, 'light'],
    ]);

    clearPushes();
    await lightBrightnessChar.triggerSet(50);
    expect(transport.writes).toEqual([{ [DP.lightBrightness]: 50 }]);
    expect(lightService.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.Brightness, 50]]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'levelControl', { currentLevel: percentToMatterLevel(50), minLevel: 1, maxLevel: 254 }, 'light'],
    ]);

    clearPushes();
    await sleepOnChar.triggerSet(true);
    expect(transport.writes).toEqual([{ [DP.mode]: 'Sleep' }]);
    expect(sleepService.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, true]]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: true }, 'sleep'],
    ]);

    // 3. Matter Fan speed command -> updates Transport, HAP, Remembered Speed, and Matter once each.
    clearPushes();
    await matterAcc.handlers?.fanControl?.percentSettingChange?.({ percentSetting: 100, oldPercentSetting: 60 }, ctx);
    expect(transport.writes).toEqual([{ [DP.power]: true, [DP.speed]: 5 }]);
    expect(hapFixture.context.lastSpeedStep).toBe(5);
    expect(speedChar.triggerGet()).toBe(100);
    expect(fanService.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.Active, host.Characteristic.Active.ACTIVE],
      [host.Characteristic.RotationSpeed, 100],
    ]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: true }],
      [matterAcc.UUID, 'fanControl', { fanMode: 3, fanModeSequence: 0, percentCurrent: 100, percentSetting: 100 }],
    ]);

    // 4. Matter atomic moveToLevelWithOnOff -> single Transport write, single HAP & Matter push per field.
    clearPushes();
    await lightPart.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: percentToMatterLevel(40),
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.writes).toEqual([{ [DP.lightPower]: true, [DP.lightBrightness]: 40 }]);
    expect(lightOnChar.triggerGet()).toBe(true);
    expect(lightBrightnessChar.triggerGet()).toBe(40);
    expect(lightService.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.On, true],
      [host.Characteristic.Brightness, 40],
    ]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: true }, 'light'],
      [matterAcc.UUID, 'levelControl', { currentLevel: percentToMatterLevel(40), minLevel: 1, maxLevel: 254 }, 'light'],
    ]);

    // 5. Matter Sleep off -> updates HAP Sleep switch and Matter sleep.onOff once each.
    clearPushes();
    await sleepPart.handlers?.onOff?.off?.({}, ctx);
    expect(transport.writes).toEqual([{ [DP.mode]: 'Normal' }]);
    expect(sleepOnChar.triggerGet()).toBe(false);
    expect(sleepService.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, false]]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: false }, 'sleep'],
    ]);

    // 6. Inbound external Fan DP (wall switch / Smart Life app) -> pushes to BOTH HAP and Matter.
    clearPushes();
    transport.emitDps({ [DP.power]: false });
    expect(activeChar.triggerGet()).toBe(host.Characteristic.Active.INACTIVE);
    expect(speedChar.triggerGet()).toBe(100); // Remembered Speed retained while off
    expect(fanService.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.Active, host.Characteristic.Active.INACTIVE],
      [host.Characteristic.RotationSpeed, 100],
    ]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: false }],
      [matterAcc.UUID, 'fanControl', { fanMode: 0, fanModeSequence: 0, percentCurrent: 0, percentSetting: 0 }],
    ]);

    clearPushes();
    transport.emitDps({ [DP.mode]: 'eco' });
    expect(sleepOnChar.triggerGet()).toBe(false);
    expect(sleepService.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, false]]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [matterAcc.UUID, 'onOff', { onOff: false }, 'sleep'],
    ]);

    // 7. HAP-only rotation direction -> updates HAP only, ZERO Matter cluster pushes.
    clearPushes();
    await directionChar.triggerSet(host.Characteristic.RotationDirection.COUNTER_CLOCKWISE);
    expect(transport.writes).toEqual([{ [DP.direction]: 'reverse' }]);
    expect(directionChar.triggerGet()).toBe(host.Characteristic.RotationDirection.COUNTER_CLOCKWISE);
    expect(fanService.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.RotationDirection, host.Characteristic.RotationDirection.COUNTER_CLOCKWISE],
    ]);
    expect(matter.updateAccessoryState).not.toHaveBeenCalled();

    clearPushes();
    transport.emitDps({ [DP.direction]: 'forward' });
    expect(fanService.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.RotationDirection, host.Characteristic.RotationDirection.CLOCKWISE],
    ]);
    expect(matter.updateAccessoryState).not.toHaveBeenCalled();
  });

  it('supports Matter-only Home Assistant mode end-to-end with cached Remembered Speed, OnOffOutlet Sleep, and atomic light control', async () => {
    const host = createHomebridgeHost({ hapEnabled: false, matterEnabled: true });
    const matter = host.matter!;
    const platform = new HomebridgeVentairCeilingFan(
      host.log,
      { platform: 'VentairCeilingFan', devices: [fullDevice] },
      host.api,
    );

    const uuid = matterUuid(fullDevice.id);
    platform.configureMatterAccessory(
      cachedMatterAccessory(matter, uuid, fullDevice.name, {
        fanControl: { percentSetting: 80, percentCurrent: 80 },
      }),
    );

    await platform.discoverDevices();

    expect(host.api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(host.registeredHapAccessories.size).toBe(0);

    const matterAcc = host.registeredMatterAccessories.get(uuid)!;
    const transport = vi.mocked(TuyapiDevice).mock.results[0].value as FakeTuyaDevice;
    await vi.waitFor(() => expect(transport.connected).toBe(true));

    const sleepPart = matterAcc.parts!.find(p => p.id === 'sleep')!;
    const lightPart = matterAcc.parts!.find(p => p.id === 'light')!;
    expect(sleepPart.deviceType).toBe(matter.deviceTypes.OnOffOutlet);
    expect(lightPart.deviceType).toBe(matter.deviceTypes.DimmableLight);

    const ctx = host.matterContext;
    matter.updateAccessoryState.mockClear();
    transport.writes.length = 0;

    // Turning Fan on resumes Remembered Speed seeded from cached Matter percentSetting (80% -> step 4)
    // and pushes BOTH onOff and fanControl together once each (ADR-0002).
    await matterAcc.handlers?.onOff?.on?.({}, ctx);
    expect(transport.writes).toEqual([{ [DP.power]: true, [DP.speed]: 4 }]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [uuid, 'onOff', { onOff: true }],
      [uuid, 'fanControl', { fanMode: 3, fanModeSequence: 0, percentCurrent: 80, percentSetting: 80 }],
    ]);

    // Turning Fan off pushes BOTH onOff and fanControl together once each.
    matter.updateAccessoryState.mockClear();
    transport.writes.length = 0;
    await matterAcc.handlers?.onOff?.off?.({}, ctx);
    expect(transport.writes).toEqual([{ [DP.power]: false }]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [uuid, 'onOff', { onOff: false }],
      [uuid, 'fanControl', { fanMode: 0, fanModeSequence: 0, percentCurrent: 0, percentSetting: 0 }],
    ]);

    // OnOffOutlet Sleep part toggles DP.mode cleanly once per command.
    matter.updateAccessoryState.mockClear();
    transport.writes.length = 0;
    await sleepPart.handlers?.onOff?.on?.({}, ctx);
    expect(transport.writes).toEqual([{ [DP.mode]: 'Sleep' }]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [uuid, 'onOff', { onOff: true }, 'sleep'],
    ]);

    matter.updateAccessoryState.mockClear();
    transport.writes.length = 0;
    await sleepPart.handlers?.onOff?.off?.({}, ctx);
    expect(transport.writes).toEqual([{ [DP.mode]: 'Normal' }]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [uuid, 'onOff', { onOff: false }, 'sleep'],
    ]);

    // Atomic moveToLevelWithOnOff above minLevel and power-off at minLevel.
    matter.updateAccessoryState.mockClear();
    transport.writes.length = 0;
    await lightPart.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: percentToMatterLevel(50),
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.writes).toEqual([{ [DP.lightPower]: true, [DP.lightBrightness]: 50 }]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [uuid, 'onOff', { onOff: true }, 'light'],
      [uuid, 'levelControl', { currentLevel: percentToMatterLevel(50), minLevel: 1, maxLevel: 254 }, 'light'],
    ]);

    matter.updateAccessoryState.mockClear();
    transport.writes.length = 0;
    await lightPart.handlers?.levelControl?.moveToLevelWithOnOff?.({
      level: 1,
      transitionTime: null,
      optionsMask: {},
      optionsOverride: {},
    }, ctx);
    expect(transport.writes).toEqual([{ [DP.lightPower]: false }]);
    expect(matter.updateAccessoryState.mock.calls).toEqual([
      [uuid, 'onOff', { onOff: false }, 'light'],
    ]);

    // External HAP-only direction change produces zero Matter pushes.
    matter.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.direction]: 'reverse' });
    expect(matter.updateAccessoryState).not.toHaveBeenCalled();
  });

  it('persists Remembered Speed across a dual-transport restart and resumes it from either HAP or Matter', async () => {
    // First boot: Matter sets speed to 80% (step 4), persisting lastSpeedStep in HAP context.
    const host1 = createHomebridgeHost({ hapEnabled: true, matterEnabled: true });
    const platform1 = new HomebridgeVentairCeilingFan(
      host1.log,
      { platform: 'VentairCeilingFan', devices: [fullDevice] },
      host1.api,
    );
    await platform1.discoverDevices();

    const hapUuid = host1.api.hap.uuid.generate(fullDevice.id);
    const hapFixture1 = host1.registeredHapAccessories.get(hapUuid)!;
    const matterAcc1 = host1.registeredMatterAccessories.get(matterUuid(fullDevice.id))!;
    const transport1 = vi.mocked(TuyapiDevice).mock.results[0].value as FakeTuyaDevice;
    await vi.waitFor(() => expect(transport1.connected).toBe(true));

    await matterAcc1.handlers?.fanControl?.percentSettingChange?.({ percentSetting: 80, oldPercentSetting: 0 }, host1.matterContext);
    expect(hapFixture1.context.lastSpeedStep).toBe(4);
    expect(host1.api.updatePlatformAccessories).toHaveBeenCalledWith([hapFixture1.accessory]);
    host1.emit('shutdown');

    // Second boot: restore cached HAP accessory with persisted lastSpeedStep=4; hardware omits DP 3 while off.
    const host2 = createHomebridgeHost({ hapEnabled: true, matterEnabled: true });
    const matter2 = host2.matter!;
    const cachedHap = host2.createAccessory(fullDevice.name, hapUuid);
    cachedHap.context.lastSpeedStep = hapFixture1.context.lastSpeedStep;

    const platform2 = new HomebridgeVentairCeilingFan(
      host2.log,
      { platform: 'VentairCeilingFan', devices: [fullDevice] },
      host2.api,
    );
    platform2.configureAccessory(cachedHap.accessory);
    await platform2.discoverDevices();

    const matterAcc2 = host2.registeredMatterAccessories.get(matterUuid(fullDevice.id))!;
    const transport2 = vi.mocked(TuyapiDevice).mock.results[1].value as FakeTuyaDevice;
    await vi.waitFor(() => expect(transport2.connected).toBe(true));

    transport2.emitDps({ [DP.power]: false });
    matter2.updateAccessoryState.mockClear();
    transport2.writes.length = 0;

    // Turning on from Matter resumes Speed Step 4 and syncs both HAP and Matter.
    await matterAcc2.handlers?.onOff?.on?.({}, host2.matterContext);
    expect(transport2.writes).toEqual([{ [DP.power]: true, [DP.speed]: 4 }]);
    expect(cachedHap.getCharacteristic(host2.Service.Fanv2, host2.Characteristic.Active)!.triggerGet()).toBe(1);
    expect(cachedHap.getCharacteristic(host2.Service.Fanv2, host2.Characteristic.RotationSpeed)!.triggerGet()).toBe(80);
    expect(matter2.updateAccessoryState.mock.calls).toEqual([
      [matterAcc2.UUID, 'onOff', { onOff: true }],
      [matterAcc2.UUID, 'fanControl', { fanMode: 3, fanModeSequence: 0, percentCurrent: 80, percentSetting: 80 }],
    ]);
  });

  it('reconciles failed writes consistently across both HAP and Matter', async () => {
    const host = createHomebridgeHost({ hapEnabled: true, matterEnabled: true });
    const matter = host.matter!;
    const platform = new HomebridgeVentairCeilingFan(
      host.log,
      { platform: 'VentairCeilingFan', devices: [fullDevice] },
      host.api,
    );
    await platform.discoverDevices();

    const hapUuid = host.api.hap.uuid.generate(fullDevice.id);
    const hapFixture = host.registeredHapAccessories.get(hapUuid)!;
    const matterAcc = host.registeredMatterAccessories.get(matterUuid(fullDevice.id))!;
    const transport = vi.mocked(TuyapiDevice).mock.results[0].value as FakeTuyaDevice;
    await vi.waitFor(() => expect(transport.connected).toBe(true));

    const activeChar = hapFixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!;
    const speedChar = hapFixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;

    // Hardware confirmed at power=true, step=3 (60%).
    transport.emitDps({ [DP.power]: true, [DP.speed]: 3 });
    matter.updateAccessoryState.mockClear();

    // Failed HAP write rolls back both HAP and Matter to confirmed step 3 (60%).
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('write timeout'));
    vi.spyOn(transport, 'get').mockRejectedValueOnce(new Error('read timeout'));
    await expect(speedChar.triggerSet(100)).rejects.toMatchObject({
      hapStatus: host.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    });
    expect(speedChar.triggerGet()).toBe(60);
    expect(matter.updateAccessoryState).toHaveBeenCalledWith(
      matterAcc.UUID,
      'fanControl',
      expect.objectContaining({ percentCurrent: 60, percentSetting: 60 }),
    );

    // Failed Matter write rejects with Matter Failure status and rolls back both HAP and Matter.
    matter.updateAccessoryState.mockClear();
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('device busy'));
    vi.spyOn(transport, 'get').mockResolvedValueOnce({ [DP.power]: true, [DP.speed]: 3 });
    await expect(matterAcc.handlers?.onOff?.off?.({}, host.matterContext)).rejects.toBeInstanceOf(matter.status.Failure);
    expect(activeChar.triggerGet()).toBe(host.Characteristic.Active.ACTIVE);
    expect(speedChar.triggerGet()).toBe(60);
    expect(matter.updateAccessoryState).toHaveBeenCalledWith(matterAcc.UUID, 'onOff', { onOff: true });
  });

  it('cleanly detaches Transport and Matter listeners on shutdown and rejects subsequent commands while disconnected', async () => {
    const host = createHomebridgeHost({ hapEnabled: true, matterEnabled: true });
    const matter = host.matter!;
    const platform = new HomebridgeVentairCeilingFan(
      host.log,
      { platform: 'VentairCeilingFan', devices: [fullDevice] },
      host.api,
    );
    await platform.discoverDevices();

    const hapUuid = host.api.hap.uuid.generate(fullDevice.id);
    const hapFixture = host.registeredHapAccessories.get(hapUuid)!;
    const matterAcc = host.registeredMatterAccessories.get(matterUuid(fullDevice.id))!;
    const transport = vi.mocked(TuyapiDevice).mock.results[0].value as FakeTuyaDevice;
    await vi.waitFor(() => expect(transport.connected).toBe(true));

    const fanService = hapFixture.getService(host.Service.Fanv2)!;
    const lightService = hapFixture.getService(host.Service.Lightbulb)!;
    const sleepService = hapFixture.getServiceById(host.Service.Switch, 'sleep')!;

    fanService.updateCharacteristic.mockClear();
    lightService.updateCharacteristic.mockClear();
    sleepService.updateCharacteristic.mockClear();
    matter.updateAccessoryState.mockClear();

    host.emit('shutdown');

    expect(transport.disconnect).toHaveBeenCalledTimes(1);
    expect(transport.connected).toBe(false);

    // Late DPs after shutdown must not reach HAP or Matter.
    transport.emitDps({
      [DP.power]: true,
      [DP.speed]: 4,
      [DP.mode]: 'Sleep',
      [DP.lightPower]: true,
      [DP.lightBrightness]: 80,
    });
    expect(fanService.updateCharacteristic).not.toHaveBeenCalled();
    expect(lightService.updateCharacteristic).not.toHaveBeenCalled();
    expect(sleepService.updateCharacteristic).not.toHaveBeenCalled();
    expect(matter.updateAccessoryState).not.toHaveBeenCalled();

    // Disconnected HAP getters throw HapStatusError and Matter commands throw InvalidInState.
    expect(() => hapFixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!.triggerGet())
      .toThrow(FakeHapStatusError);
    await expect(matterAcc.handlers?.onOff?.on?.({}, host.matterContext))
      .rejects.toBeInstanceOf(matter.status.InvalidInState);
  });
});
