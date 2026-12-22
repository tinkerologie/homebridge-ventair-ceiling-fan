import { describe, expect, it, vi } from 'vitest';
import { CeilingFanAccessory } from '../src/accessory.js';
import type { VentairDevice } from '../src/config.js';
import { DP } from '../src/dps.js';
import { FanStateManager } from '../src/state.js';
import { createHomebridgeHost, FakeHapStatusError, FakeTuyaDevice } from './helpers/index.js';

function harness(overrides: Partial<VentairDevice> = {}) {
  const host = createHomebridgeHost();
  const device: VentairDevice = {
    id: 'a'.repeat(20),
    key: 'k'.repeat(16),
    name: 'Family Room Fan',
    hasLight: false,
    exposeModeSwitches: false,
    version: '3.3',
    ...overrides,
  };
  const fixture = host.createAccessory(device.name, host.api.hap.uuid.generate(device.id));
  return { host, platform: host.platform, fixture, device };
}

function attachAccessory(
  platform: ReturnType<typeof harness>['platform'],
  fixture: ReturnType<typeof harness>['fixture'],
  device: VentairDevice,
  transport: FakeTuyaDevice,
): FanStateManager {
  const stateManager = new FanStateManager(device, transport, platform.log);
  new CeilingFanAccessory(platform, fixture.accessory, device, stateManager);
  return stateManager;
}

describe('fan control', () => {
  it('turning speed to 0 powers the fan off and retains the remembered speed percentage', async () => {
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const speed = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;
    const active = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!;

    await speed.triggerSet(60);
    expect(speed.triggerGet()).toBe(60);

    await speed.triggerSet(0);
    expect(transport.state[DP.power]).toBe(false);
    expect(active.triggerGet()).toBe(0);
    expect(speed.triggerGet()).toBe(60);
  });

  it('powering on from a stopped state restores step 1 when no speed is remembered', async () => {
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    const stateManager = attachAccessory(platform, fixture, device, transport);
    stateManager.start();

    await fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!.triggerSet(1);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(1);
  });

  it('powering on restores the pre-construction device speed step instead of step 1', async () => {
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    transport.state = { [DP.power]: false, [DP.speed]: 2 };
    await transport.connect();
    const stateManager = attachAccessory(platform, fixture, device, transport);
    stateManager.start();

    await fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!.triggerSet(1);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(2);
    expect(fixture.context.lastSpeedStep).toBe(2);
  });

  it('restores the remembered speed from accessory.context when DP 3 is absent on restart', async () => {
    const { host, platform, fixture, device } = harness();
    fixture.context.lastSpeedStep = 4;
    const transport = new FakeTuyaDevice();
    transport.state = { [DP.power]: false };
    await transport.connect();
    const stateManager = attachAccessory(platform, fixture, device, transport);
    stateManager.start();

    const active = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!;
    const speed = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;

    // RotationSpeed getter reports the remembered percentage even while Active=0
    expect(active.triggerGet()).toBe(0);
    expect(speed.triggerGet()).toBe(80);

    await active.triggerSet(1);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(4);
    // Persisted step was already 4, so updatePlatformAccessories is not called redundantly
    expect(platform.api.updatePlatformAccessories).not.toHaveBeenCalled();
  });

  it('awaits a pending initial refresh before choosing the speed step on Active=on and ignores step 0 reports', async () => {
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();

    let resolveInitialGet!: (dps: Record<string, number | boolean>) => void;
    const deferredGet = new Promise<Record<string, number | boolean>>(resolve => {
      resolveInitialGet = resolve;
    });
    vi.spyOn(transport, 'get').mockReturnValueOnce(deferredGet);

    const stateManager = attachAccessory(platform, fixture, device, transport);
    stateManager.start();

    const active = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!;
    const speed = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;

    // Trigger Active=on while the initial get() is still pending
    const setSpy = vi.spyOn(transport, 'set');
    const activatePromise = active.triggerSet(1);
    let activationCompleted = false;
    void activatePromise.then(() => {
      activationCompleted = true;
    });
    await Promise.resolve();
    expect(activationCompleted).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();

    resolveInitialGet({ [DP.power]: false, [DP.speed]: 3 });
    await activatePromise;

    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(3);
    expect(fixture.context.lastSpeedStep).toBe(3);
    expect(platform.api.updatePlatformAccessories).toHaveBeenCalledTimes(1);

    // A subsequent device report with step 0 while off must not erase the remembered step
    transport.emitDps({ [DP.power]: false, [DP.speed]: 0 });
    expect(active.triggerGet()).toBe(0);
    expect(speed.triggerGet()).toBe(60);
  });

  it('throws while disconnected instead of reporting stale state and never connects the transport itself', async () => {
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice(); // never started
    const connectSpy = vi.spyOn(transport, 'connect');
    attachAccessory(platform, fixture, device, transport);

    // Flush microtasks to verify CeilingFanAccessory does not schedule a deferred connect().
    await Promise.resolve();
    expect(connectSpy).not.toHaveBeenCalled();
    expect(() => fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active)!.triggerGet()).toThrow();
  });

  it('sleep switch on writes Sleep, off writes Normal', async () => {
    const { host, platform, fixture, device } = harness({ exposeModeSwitches: true });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const sleepOn = fixture.getCharacteristic(host.Service.Switch, host.Characteristic.On, 'sleep')!;

    // The Sleep switch writes only Normal/Sleep, and the device requires capitalised
    // strings. Other modes exist -- a fan reported "eco" -- but this switch does not
    // write them; whether they are writable over the LAN is untested.
    await sleepOn.triggerSet(true);
    expect(transport.state[DP.mode]).toBe('Sleep');

    await sleepOn.triggerSet(false);
    expect(transport.state[DP.mode]).toBe('Normal');
  });

  it('exposes no mode switch when exposeModeSwitches is false', async () => {
    const { host, platform, fixture, device } = harness({ exposeModeSwitches: false });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    expect(fixture.getService(host.Service.Switch)).toBeUndefined();
  });

  it('restoring from cache does not duplicate or throw on the Sleep switch', async () => {
    const { host, platform, fixture, device } = harness({ exposeModeSwitches: true });

    const transport1 = new FakeTuyaDevice();
    await transport1.connect();
    attachAccessory(platform, fixture, device, transport1);
    const callsAfterFirst = fixture.addService.mock.calls.length;

    // Simulates a Homebridge restart: same accessory object, already carrying the
    // Switch service from the first construction.
    const transport2 = new FakeTuyaDevice();
    await transport2.connect();
    expect(() => attachAccessory(platform, fixture, device, transport2))
      .not.toThrow();

    expect(fixture.addService.mock.calls.length).toBe(callsAfterFirst);
    expect(fixture.getCharacteristic(host.Service.Switch, host.Characteristic.On, 'sleep')).toBeDefined();
  });

  it('adopts a legacy subtype-less Sleep switch instead of orphaning it', async () => {
    const { host, platform, fixture, device } = harness({ exposeModeSwitches: true });
    // Pre-fix cached accessories carry a Switch with no subtype at all — the exact
    // shape round-1's bare `addService(S.Switch, label)` used to create.
    const legacy = fixture.accessory.addService(host.Service.Switch, 'Sleep');

    const transport = new FakeTuyaDevice();
    await transport.connect();
    expect(() => attachAccessory(platform, fixture, device, transport))
      .not.toThrow();

    const switches = fixture.services.filter(s => s.UUID === host.Service.Switch.UUID);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toBe(legacy);
  });

  it('consolidates a legacy switch plus the round-1 subtyped duplicate into one', async () => {
    const { host, platform, fixture, device } = harness({ exposeModeSwitches: true });
    // Reproduces the live bridge state: the original subtype-less Switch, plus the
    // subtyped one round-1's getServiceById(Switch, 'sleep') added alongside it
    // because it never matched the untyped one.
    fixture.accessory.addService(host.Service.Switch, 'Sleep');
    const subtyped = fixture.accessory.addService(host.Service.Switch, 'Sleep', 'sleep');
    expect(fixture.services.filter(s => s.UUID === host.Service.Switch.UUID)).toHaveLength(2);

    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const switches = fixture.services.filter(s => s.UUID === host.Service.Switch.UUID);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toBe(subtyped);
  });

  it('write() rolls back optimistic state and throws SERVICE_COMMUNICATION_FAILURE on a rejected transport write', async () => {
    const { host, platform, fixture, device } = harness({ exposeModeSwitches: true });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    vi.spyOn(transport, 'set').mockRejectedValue(new Error('device unreachable'));
    attachAccessory(platform, fixture, device, transport);
    // The device reports its own state first. Rollback restores that confirmed value —
    // never the failed write's optimistic snapshot, which under overlapping writes can
    // hold a value the fan never received.
    transport.emitDps({ [DP.mode]: 'Normal' });

    const sleepOn = fixture.getCharacteristic(host.Service.Switch, host.Characteristic.On, 'sleep')!;

    // Sleep.On's onSet chains write().then(syncModeSwitch); write() now rejects on a
    // failed transport write instead of swallowing the error, so HomeKit reverts the
    // switch instead of showing a value the hardware never took.
    await expect(sleepOn.triggerSet(true)).rejects.toThrow();
    expect(platform.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('write failed'),
      'device unreachable',
    );
    // State was rolled back to its pre-write value (mode stayed Normal, not Sleep).
    expect(sleepOn.triggerGet()).toBe(false);
  });

  it('an older write failing after a newer write already succeeded does not roll back the newer state', async () => {
    // Reproduces: two RotationSpeed commands land close together (e.g. a HomeKit
    // automation immediately followed by a user drag). The older one is still
    // in flight on the wire when the newer one starts, applies its own optimistic
    // state, and succeeds. Only THEN does the older command's write fail. Before
    // version-gating, its rollback unconditionally restored its own pre-write
    // snapshot — wiping out the newer command's already-confirmed success even
    // though the fan genuinely holds the newer value.
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const speed = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;

    let rejectOlder!: (error: unknown) => void;
    const olderSetPromise = new Promise<void>((_, reject) => {
      rejectOlder = reject;
    });
    // Only the very next transport.set() call (the older write's) hangs — the newer
    // write's call falls through to FakeTuyaDevice's normal, immediately-resolving
    // behaviour.
    vi.spyOn(transport, 'set').mockImplementationOnce(() => olderSetPromise);

    const older = speed.triggerSet(20); // step 1, stuck in flight
    await speed.triggerSet(60); // step 3, completes first

    expect(speed.triggerGet()).toBe(60);
    expect(transport.state[DP.speed]).toBe(3);

    // Now the older, superseded write finally fails.
    rejectOlder(new Error('device unreachable'));
    await expect(older).rejects.toThrow();

    // The newer, successful value must survive — nothing rolled it back.
    expect(speed.triggerGet()).toBe(60);
    expect(transport.state[DP.speed]).toBe(3);
    expect(platform.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('write failed'),
      'device unreachable',
    );
    // fails if reverted: an unconditional `Object.assign(this.state, previous)` in
    // write()'s catch restores speedStep to 0/power to false here, and the assertions
    // above fail.
  });

  it('does not restore a superseded write value the fan never received when reconciliation cannot read the device', async () => {
    // Three overlapping speed commands; the last one fails. Its own pre-write snapshot
    // holds the SECOND command's optimistic value — a value that was never sent to the
    // fan, because that command is still stuck in flight. With the authoritative read
    // unavailable too, the only trustworthy fallback is the last value the device itself
    // reported, not the accessory's own guess.
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const speed = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!;

    // The fan tells us what it is actually doing: full speed.
    transport.emitDps({ [DP.power]: true, [DP.speed]: 5 });
    expect(speed.triggerGet()).toBe(100);

    // The device goes unreachable: the two earlier writes hang on the wire, the third
    // rejects, and the reconciling read cannot get through either.
    vi.spyOn(transport, 'get').mockRejectedValue(new Error('device unreachable'));
    vi.spyOn(transport, 'set')
      .mockImplementationOnce(() => new Promise<void>(() => {})) // step 1 — stuck in flight
      .mockImplementationOnce(() => new Promise<void>(() => {})) // step 2 — stuck in flight
      .mockRejectedValueOnce(new Error('device unreachable')); // step 3 — fails

    void speed.triggerSet(20);
    void speed.triggerSet(40);
    await expect(speed.triggerSet(60)).rejects.toThrow();

    // 40% is the superseded middle command's optimistic value — the fan never saw it.
    expect(speed.triggerGet()).toBe(100);
    // fails if reverted: the `previous[key]` fallback restores 40 here, publishing a
    // speed the hardware never held.
  });

  it('removes every Sleep switch when exposeModeSwitches is off, not just the subtyped one', async () => {
    const { host, platform, fixture, device } = harness({ exposeModeSwitches: false });
    fixture.accessory.addService(host.Service.Switch, 'Sleep');
    fixture.accessory.addService(host.Service.Switch, 'Sleep', 'sleep');

    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    expect(fixture.services.filter(s => s.UUID === host.Service.Switch.UUID)).toHaveLength(0);
  });

  it('removes a cached Lightbulb service when hasLight is turned off', async () => {
    const { host, platform, fixture, device } = harness({ hasLight: false });
    fixture.accessory.addService(host.Service.Lightbulb, 'Family Room Fan Light');

    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    expect(fixture.services.filter(s => s.UUID === host.Service.Lightbulb.UUID)).toHaveLength(0);
  });

  it('exercises RotationDirection getter/setter, disconnected error, and failed-write rollback', async () => {
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    attachAccessory(platform, fixture, device, transport);

    const direction = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationDirection)!;

    // Disconnected getter throws SERVICE_COMMUNICATION_FAILURE.
    expect(() => direction.triggerGet()).toThrow(FakeHapStatusError);
    try {
      direction.triggerGet();
    } catch (err) {
      expect((err as FakeHapStatusError).hapStatus).toBe(host.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    await transport.connect();
    expect(direction.triggerGet()).toBe(host.Characteristic.RotationDirection.CLOCKWISE);

    await direction.triggerSet(host.Characteristic.RotationDirection.COUNTER_CLOCKWISE);
    expect(transport.state[DP.direction]).toBe('reverse');
    expect(direction.triggerGet()).toBe(host.Characteristic.RotationDirection.COUNTER_CLOCKWISE);

    await direction.triggerSet(host.Characteristic.RotationDirection.CLOCKWISE);
    expect(transport.state[DP.direction]).toBe('forward');
    expect(direction.triggerGet()).toBe(host.Characteristic.RotationDirection.CLOCKWISE);

    // Confirm 'forward' from the Fan, then reject a reverse write -> rolls back and throws HapStatusError.
    transport.emitDps({ [DP.direction]: 'forward' });
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(transport, 'get').mockRejectedValueOnce(new Error('read failed'));

    await expect(direction.triggerSet(host.Characteristic.RotationDirection.COUNTER_CLOCKWISE)).rejects.toMatchObject({
      hapStatus: host.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    });
    expect(direction.triggerGet()).toBe(host.Characteristic.RotationDirection.CLOCKWISE);
  });

  it('exercises Lightbulb On and Brightness getters/setters, disconnected errors, and failed-write rollback', async () => {
    const { host, platform, fixture, device } = harness({ hasLight: true });
    const transport = new FakeTuyaDevice();
    attachAccessory(platform, fixture, device, transport);

    const lightOn = fixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.On)!;
    const brightness = fixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.Brightness)!;

    // Disconnected getters throw SERVICE_COMMUNICATION_FAILURE.
    expect(() => lightOn.triggerGet()).toThrow(FakeHapStatusError);
    expect(() => brightness.triggerGet()).toThrow(FakeHapStatusError);

    await transport.connect();
    expect(lightOn.triggerGet()).toBe(false);
    expect(brightness.triggerGet()).toBe(100);

    await lightOn.triggerSet(true);
    expect(transport.state[DP.lightPower]).toBe(true);
    expect(lightOn.triggerGet()).toBe(true);

    await brightness.triggerSet(45);
    expect(transport.state[DP.lightBrightness]).toBe(45);
    expect(brightness.triggerGet()).toBe(45);

    await lightOn.triggerSet(false);
    expect(transport.state[DP.lightPower]).toBe(false);
    expect(lightOn.triggerGet()).toBe(false);

    // Failed light writes throw SERVICE_COMMUNICATION_FAILURE and roll back to lastConfirmed.
    transport.emitDps({ [DP.lightPower]: false, [DP.lightBrightness]: 45 });
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('light write failed'));
    vi.spyOn(transport, 'get').mockRejectedValueOnce(new Error('read failed'));
    await expect(lightOn.triggerSet(true)).rejects.toMatchObject({
      hapStatus: host.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    });
    expect(lightOn.triggerGet()).toBe(false);

    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('brightness write failed'));
    vi.spyOn(transport, 'get').mockRejectedValueOnce(new Error('read failed'));
    await expect(brightness.triggerSet(90)).rejects.toMatchObject({
      hapStatus: host.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    });
    expect(brightness.triggerGet()).toBe(45);
  });

  it('pushes inbound Fan state updates to only the affected HAP characteristics', async () => {
    const { host, platform, fixture, device } = harness({ hasLight: true, exposeModeSwitches: true });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const fan = fixture.getService(host.Service.Fanv2)!;
    const light = fixture.getService(host.Service.Lightbulb)!;
    const sleep = fixture.getServiceById(host.Service.Switch, 'sleep')!;

    const clearAll = () => {
      fan.updateCharacteristic.mockClear();
      light.updateCharacteristic.mockClear();
      sleep.updateCharacteristic.mockClear();
    };

    // Inbound fan speed update pushes Active + RotationSpeed and persists Remembered Speed.
    transport.emitDps({ [DP.power]: true, [DP.speed]: 4 });
    expect(fan.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.Active, host.Characteristic.Active.ACTIVE],
      [host.Characteristic.RotationSpeed, 80],
    ]);
    expect(light.updateCharacteristic).not.toHaveBeenCalled();
    expect(sleep.updateCharacteristic).not.toHaveBeenCalled();
    expect(fixture.context.lastSpeedStep).toBe(4);
    expect(platform.api.updatePlatformAccessories).toHaveBeenCalledWith([fixture.accessory]);

    // Inbound power-off pushes Active=INACTIVE while preserving remembered RotationSpeed (80%).
    clearAll();
    transport.emitDps({ [DP.power]: false });
    expect(fan.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.Active, host.Characteristic.Active.INACTIVE],
      [host.Characteristic.RotationSpeed, 80],
    ]);
    expect(light.updateCharacteristic).not.toHaveBeenCalled();
    expect(sleep.updateCharacteristic).not.toHaveBeenCalled();

    // Inbound direction update pushes ONLY RotationDirection.
    clearAll();
    transport.emitDps({ [DP.direction]: 'reverse' });
    expect(fan.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.RotationDirection, host.Characteristic.RotationDirection.COUNTER_CLOCKWISE],
    ]);
    expect(light.updateCharacteristic).not.toHaveBeenCalled();
    expect(sleep.updateCharacteristic).not.toHaveBeenCalled();

    clearAll();
    transport.emitDps({ [DP.direction]: 'forward' });
    expect(fan.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.RotationDirection, host.Characteristic.RotationDirection.CLOCKWISE],
    ]);

    // Inbound mode updates push ONLY the Sleep Switch (Sleep -> true, eco -> false, Normal -> false).
    clearAll();
    transport.emitDps({ [DP.mode]: 'Sleep' });
    expect(sleep.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, true]]);
    expect(fan.updateCharacteristic).not.toHaveBeenCalled();
    expect(light.updateCharacteristic).not.toHaveBeenCalled();

    clearAll();
    transport.emitDps({ [DP.mode]: 'eco' });
    expect(sleep.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, false]]);
    expect(fan.updateCharacteristic).not.toHaveBeenCalled();
    expect(light.updateCharacteristic).not.toHaveBeenCalled();

    clearAll();
    transport.emitDps({ [DP.mode]: 'Normal' });
    expect(sleep.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, false]]);

    // Inbound light power pushes ONLY Lightbulb.On.
    clearAll();
    transport.emitDps({ [DP.lightPower]: true });
    expect(light.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, true]]);
    expect(fan.updateCharacteristic).not.toHaveBeenCalled();
    expect(sleep.updateCharacteristic).not.toHaveBeenCalled();

    // Inbound light brightness pushes ONLY Lightbulb.Brightness.
    clearAll();
    transport.emitDps({ [DP.lightBrightness]: 65 });
    expect(light.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.Brightness, 65]]);
    expect(fan.updateCharacteristic).not.toHaveBeenCalled();
    expect(sleep.updateCharacteristic).not.toHaveBeenCalled();
  });

  it('safely ignores inbound light and mode DPs when optional HAP services are disabled', async () => {
    const { host, platform, fixture, device } = harness({ hasLight: false, exposeModeSwitches: false });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const fan = fixture.getService(host.Service.Fanv2)!;
    fan.updateCharacteristic.mockClear();

    expect(() => {
      transport.emitDps({ [DP.lightPower]: true, [DP.lightBrightness]: 55, [DP.mode]: 'Sleep' });
    }).not.toThrow();
    expect(fan.updateCharacteristic).not.toHaveBeenCalled();
  });

  it('pushes each affected HAP characteristic once per command with echoOnSet enabled', async () => {
    const { host, platform, fixture, device } = harness({ hasLight: true, exposeModeSwitches: true });
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const fan = fixture.getService(host.Service.Fanv2)!;
    const light = fixture.getService(host.Service.Lightbulb)!;
    const sleep = fixture.getServiceById(host.Service.Switch, 'sleep')!;

    await fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed)!.triggerSet(60);
    expect(fan.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.Active, host.Characteristic.Active.ACTIVE],
      [host.Characteristic.RotationSpeed, 60],
    ]);

    fan.updateCharacteristic.mockClear();
    await fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationDirection)!
      .triggerSet(host.Characteristic.RotationDirection.COUNTER_CLOCKWISE);
    expect(fan.updateCharacteristic.mock.calls).toEqual([
      [host.Characteristic.RotationDirection, host.Characteristic.RotationDirection.COUNTER_CLOCKWISE],
    ]);

    light.updateCharacteristic.mockClear();
    await fixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.On)!.triggerSet(true);
    expect(light.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, true]]);

    light.updateCharacteristic.mockClear();
    await fixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.Brightness)!.triggerSet(35);
    expect(light.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.Brightness, 35]]);

    sleep.updateCharacteristic.mockClear();
    await fixture.getCharacteristic(host.Service.Switch, host.Characteristic.On, 'sleep')!.triggerSet(true);
    expect(sleep.updateCharacteristic.mock.calls).toEqual([[host.Characteristic.On, true]]);
  });
});

describe('accessory information', () => {
  it('reports the package version as the firmware revision', async () => {
    // It was hardcoded '2.0.0', so every release silently reported a stale version to
    // HomeKit until someone remembered to edit a second place. Assert against
    // package.json so a future bump cannot drift again.
    const { createRequire } = await import('node:module');
    const pkg = createRequire(import.meta.url)('../package.json') as { version: string };

    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    attachAccessory(platform, fixture, device, transport);

    const info = fixture.getService(host.Service.AccessoryInformation)!;
    expect(info.getCharacteristic(host.Characteristic.Manufacturer).value).toBe('Ventair');
    expect(info.getCharacteristic(host.Characteristic.Model).value).toBe('Skyfan DC');
    expect(info.getCharacteristic(host.Characteristic.FirmwareRevision).value).toBe(pkg.version);
  });

  it('seeds ConfiguredName on new services and preserves user renames across restarts', async () => {
    const { host, platform, fixture, device } = harness({
      hasLight: true,
      exposeModeSwitches: true,
    });
    const transport1 = new FakeTuyaDevice();
    attachAccessory(platform, fixture, device, transport1);

    const fan = fixture.getService(host.Service.Fanv2)!;
    const light = fixture.getService(host.Service.Lightbulb)!;
    const sleep = fixture.getServiceById(host.Service.Switch, 'sleep')!;

    expect(fan.getCharacteristic(host.Characteristic.ConfiguredName).value).toBe(device.name);
    expect(light.getCharacteristic(host.Characteristic.ConfiguredName).value).toBe(`${device.name} Light`);
    expect(sleep.getCharacteristic(host.Characteristic.ConfiguredName).value).toBe(`${device.name} Sleep`);

    // Simulate the user renaming each tile in Apple Home.
    fan.setCharacteristic(host.Characteristic.ConfiguredName, 'Lounge Breeze');
    light.setCharacteristic(host.Characteristic.ConfiguredName, 'Lounge Ceiling Lamp');
    sleep.setCharacteristic(host.Characteristic.ConfiguredName, 'Night Mode');

    // Restart Homebridge with the same cached accessory.
    const transport2 = new FakeTuyaDevice();
    attachAccessory(platform, fixture, device, transport2);

    expect(fan.getCharacteristic(host.Characteristic.ConfiguredName).value).toBe('Lounge Breeze');
    expect(light.getCharacteristic(host.Characteristic.ConfiguredName).value).toBe('Lounge Ceiling Lamp');
    expect(sleep.getCharacteristic(host.Characteristic.ConfiguredName).value).toBe('Night Mode');
    // Display Name is still kept in sync on launch.
    expect(fan.getCharacteristic(host.Characteristic.Name).value).toBe(device.name);
    expect(light.getCharacteristic(host.Characteristic.Name).value).toBe(`${device.name} Light`);
    expect(sleep.getCharacteristic(host.Characteristic.Name).value).toBe('Sleep');
  });

  it('re-seeds ConfiguredName when a cached service carries an empty string value', () => {
    const { host, platform, fixture, device } = harness();
    const cachedFan = fixture.accessory.addService(host.Service.Fanv2);
    cachedFan.setCharacteristic(host.Characteristic.ConfiguredName, '');

    const transport = new FakeTuyaDevice();
    attachAccessory(platform, fixture, device, transport);

    expect(fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.ConfiguredName)?.value).toBe(device.name);
  });

  it('exposes the Fanv2, Lightbulb, and Sleep Switch services and required characteristics with whole-step props', async () => {
    const { host, platform, fixture, device } = harness({
      hasLight: true,
      exposeModeSwitches: true,
    });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    attachAccessory(platform, fixture, device, transport);

    const serviceUUIDs = fixture.services.map(s => s.UUID);
    expect(serviceUUIDs).toContain(host.Service.Fanv2.UUID);
    expect(serviceUUIDs).toContain(host.Service.Lightbulb.UUID);
    expect(serviceUUIDs).toContain(host.Service.Switch.UUID);

    const sleepSwitch = fixture.services.find(s => s.UUID === host.Service.Switch.UUID);
    expect(sleepSwitch?.subtype).toBe('sleep');

    // Fanv2 characteristics
    const active = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.Active);
    const speed = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationSpeed);
    const direction = fixture.getCharacteristic(host.Service.Fanv2, host.Characteristic.RotationDirection);
    expect(active?.onGetHandler).toBeTypeOf('function');
    expect(active?.onSetHandler).toBeTypeOf('function');
    expect(speed?.onGetHandler).toBeTypeOf('function');
    expect(speed?.onSetHandler).toBeTypeOf('function');
    expect(speed?.props).toEqual({
      minValue: 0,
      maxValue: 100,
      minStep: 20,
    });
    expect(direction?.onGetHandler).toBeTypeOf('function');
    expect(direction?.onSetHandler).toBeTypeOf('function');

    // Lightbulb characteristics
    const lightOn = fixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.On);
    const lightBrightness = fixture.getCharacteristic(host.Service.Lightbulb, host.Characteristic.Brightness);
    expect(lightOn?.onGetHandler).toBeTypeOf('function');
    expect(lightOn?.onSetHandler).toBeTypeOf('function');
    expect(lightBrightness?.onGetHandler).toBeTypeOf('function');
    expect(lightBrightness?.onSetHandler).toBeTypeOf('function');

    // Sleep Switch characteristic
    const sleepOn = fixture.getCharacteristic(host.Service.Switch, host.Characteristic.On, 'sleep');
    expect(sleepOn?.onGetHandler).toBeTypeOf('function');
    expect(sleepOn?.onSetHandler).toBeTypeOf('function');
  });

  it('unsubscribes state and Remembered Speed listeners idempotently on detach()', async () => {
    const { host, platform, fixture, device } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    const stateManager = new FanStateManager(device, transport, platform.log);
    const accessory = new CeilingFanAccessory(platform, fixture.accessory, device, stateManager);

    const fan = fixture.getService(host.Service.Fanv2)!;
    fan.updateCharacteristic.mockClear();
    vi.mocked(platform.api.updatePlatformAccessories!).mockClear();

    accessory.detach();
    accessory.detach(); // idempotent

    transport.emitDps({ [DP.power]: true, [DP.speed]: 4 });
    expect(fan.updateCharacteristic).not.toHaveBeenCalled();
    expect(platform.api.updatePlatformAccessories).not.toHaveBeenCalled();
  });
});
