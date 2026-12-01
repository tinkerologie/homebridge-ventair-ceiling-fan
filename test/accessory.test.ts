import { describe, expect, it, vi } from 'vitest';
import { DP } from '../src/dps.js';
import { FakeTuyaDevice } from '../src/tuya/device.js';
import { CeilingFanAccessory } from '../src/accessory.js';

// Minimal HAP doubles: record handlers so tests can invoke them directly.
function harness(overrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, { onSet?: (v: unknown) => Promise<void>; onGet?: () => unknown; props?: Record<string, unknown> }>();
  const characteristic = (key: string) => {
    const entry = handlers.get(key) ?? {};
    handlers.set(key, entry);
    const chain = {
      onSet(fn: (v: unknown) => Promise<void>) { entry.onSet = fn; return chain; },
      onGet(fn: () => unknown) { entry.onGet = fn; return chain; },
      setProps(props: Record<string, unknown>) { entry.props = props; return chain; },
      updateValue() { return chain; },
    };
    return chain;
  };
  /** Every setCharacteristic(type, value) the accessory performed, in order. */
  const setChars: [string, unknown][] = [];
  // UUID/subtype fields mirror real HAP Service instances closely enough for the
  // accessory's own getService/getServiceById/services-filter reconciliation logic
  // to behave the same way it does against a real Homebridge accessory.
  const service = (name: string, uuid: string, subtype?: string) => ({
    UUID: uuid,
    subtype,
    setCharacteristic(c: string, v: unknown) { setChars.push([c, v]); return service(name, uuid, subtype); },
    getCharacteristic(c: string) { return characteristic(`${name}.${c}`); },
    updateCharacteristic: vi.fn(),
    displayName: name,
  });

  // A live array, like `PlatformAccessory.services` — a second construction against
  // the same accessory (simulating a Homebridge restart restoring from cache) sees
  // whatever services are already attached instead of a fresh empty store.
  // Seeded with AccessoryInformation, as a real cached PlatformAccessory always is.
  // Without it `getService(AccessoryInformation)?.` short-circuited and the whole
  // manufacturer/model/serial/firmware chain silently never ran in these tests.
  const services: ReturnType<typeof service>[] = [service('Info', 'Info')];

  const platform = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    Service: { AccessoryInformation: 'Info', Fanv2: 'Fanv2', Lightbulb: 'Lightbulb', Switch: 'Switch' },
    Characteristic: {
      Manufacturer: 'Manufacturer', Model: 'Model', Name: 'Name', ConfiguredName: 'ConfiguredName',
      SerialNumber: 'SerialNumber', FirmwareRevision: 'FirmwareRevision',
      Active: Object.assign('Active', { ACTIVE: 1, INACTIVE: 0 }),
      RotationSpeed: 'RotationSpeed',
      RotationDirection: Object.assign('RotationDirection', { CLOCKWISE: 0, COUNTER_CLOCKWISE: 1 }),
      On: 'On', Brightness: 'Brightness',
    },
    api: {
      hap: { HapStatusError: class extends Error {}, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 } },
      updatePlatformAccessories: vi.fn(),
    },
  };

  const addService = vi.fn((t: string, name?: string, subtype?: string) => {
    const svc = service(name ?? t, t, subtype);
    services.push(svc);
    return svc;
  });

  const accessory = {
    context: {} as Record<string, unknown>,
    services,
    // Real getService() matches by UUID only — first hit wins regardless of subtype.
    getService: (t: string) => services.find(s => s.UUID === t),
    addService,
    getServiceById: (t: string, subtype: string) => services.find(s => s.UUID === t && s.subtype === subtype),
    removeService: vi.fn((svc: unknown) => {
      const i = services.indexOf(svc as (typeof services)[number]);
      if (i !== -1) {
        services.splice(i, 1);
      }
    }),
  };

  const device = { id: 'a'.repeat(20), key: 'k'.repeat(16), name: 'Family Room Fan', hasLight: false, exposeModeSwitches: false, version: '3.3' as const, ...overrides };
  return { platform, accessory, device, handlers, setChars };
}

describe('fan control', () => {
  it('turning speed to 0 powers the fan off and retains the remembered speed percentage', async () => {
    const { platform, accessory, device, handlers } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    await handlers.get('Fanv2.RotationSpeed')?.onSet?.(60);
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(60);

    await handlers.get('Fanv2.RotationSpeed')?.onSet?.(0);
    expect(transport.state[DP.power]).toBe(false);
    expect(handlers.get('Fanv2.Active')?.onGet?.()).toBe(0);
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(60);
  });

  it('powering on from a stopped state restores step 1 when no speed is remembered', async () => {
    const { platform, accessory, device, handlers } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    await handlers.get('Fanv2.Active')?.onSet?.(1);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(1);
  });

  it('powering on restores the pre-construction device speed step instead of step 1', async () => {
    const { platform, accessory, device, handlers } = harness();
    const transport = new FakeTuyaDevice();
    transport.state = { [DP.power]: false, [DP.speed]: 2 };
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    await handlers.get('Fanv2.Active')?.onSet?.(1);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(2);
    expect(accessory.context.lastSpeedStep).toBe(2);
  });

  it('restores the remembered speed from accessory.context when DP 3 is absent on restart', async () => {
    const { platform, accessory, device, handlers } = harness();
    accessory.context.lastSpeedStep = 4;
    const transport = new FakeTuyaDevice();
    transport.state = { [DP.power]: false };
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    // RotationSpeed getter reports the remembered percentage even while Active=0
    expect(handlers.get('Fanv2.Active')?.onGet?.()).toBe(0);
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(80);

    await handlers.get('Fanv2.Active')?.onSet?.(1);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(4);
    // Persisted step was already 4, so updatePlatformAccessories is not called redundantly
    expect(platform.api.updatePlatformAccessories).not.toHaveBeenCalled();
  });

  it('awaits a pending initial refresh before choosing the speed step on Active=on and ignores step 0 reports', async () => {
    const { platform, accessory, device, handlers } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();

    let resolveInitialGet!: (dps: Record<string, number | boolean>) => void;
    const deferredGet = new Promise<Record<string, number | boolean>>(resolve => {
      resolveInitialGet = resolve;
    });
    vi.spyOn(transport, 'get').mockReturnValueOnce(deferredGet);

    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    // Trigger Active=on while the initial get() is still pending
    const setSpy = vi.spyOn(transport, 'set');
    const activatePromise = handlers.get('Fanv2.Active')?.onSet?.(1);
    let activationCompleted = false;
    void activatePromise?.then(() => {
      activationCompleted = true;
    });
    await Promise.resolve();
    expect(activationCompleted).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();

    resolveInitialGet({ [DP.power]: false, [DP.speed]: 3 });
    await activatePromise;

    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(3);
    expect(accessory.context.lastSpeedStep).toBe(3);
    expect(platform.api.updatePlatformAccessories).toHaveBeenCalledTimes(1);

    // A subsequent device report with step 0 while off must not erase the remembered step
    transport.emitDps({ [DP.power]: false, [DP.speed]: 0 });
    expect(handlers.get('Fanv2.Active')?.onGet?.()).toBe(0);
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(60);
  });

  it('throws while disconnected instead of reporting stale state', async () => {
    const { platform, accessory, device, handlers } = harness();
    const transport = new FakeTuyaDevice(); // never connected
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    expect(() => handlers.get('Fanv2.Active')?.onGet?.()).toThrow();
  });

  it('sleep switch on writes Sleep, off writes Normal', async () => {
    const { platform, accessory, device, handlers } = harness({ exposeModeSwitches: true });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    // The Sleep switch writes only Normal/Sleep, and the device requires capitalised
    // strings. Other modes exist -- a fan reported "eco" -- but this switch does not
    // write them; whether they are writable over the LAN is untested.
    await handlers.get('Sleep.On')?.onSet?.(true);
    expect(transport.state[DP.mode]).toBe('Sleep');

    await handlers.get('Sleep.On')?.onSet?.(false);
    expect(transport.state[DP.mode]).toBe('Normal');
  });

  it('exposes no mode switch when exposeModeSwitches is false', async () => {
    const { platform, accessory, device, handlers } = harness({ exposeModeSwitches: false });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    expect(handlers.get('Sleep.On')).toBeUndefined();
  });

  it('restoring from cache does not duplicate or throw on the Sleep switch', async () => {
    const { platform, accessory, device, handlers } = harness({ exposeModeSwitches: true });

    const transport1 = new FakeTuyaDevice();
    await transport1.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport1);
    const callsAfterFirst = (accessory.addService as ReturnType<typeof vi.fn>).mock.calls.length;

    // Simulates a Homebridge restart: same accessory object, already carrying the
    // Switch service from the first construction.
    const transport2 = new FakeTuyaDevice();
    await transport2.connect();
    expect(() => new CeilingFanAccessory(platform as never, accessory as never, device as never, transport2))
      .not.toThrow();

    expect((accessory.addService as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterFirst);
    expect(handlers.get('Sleep.On')).toBeDefined();
  });

  it('adopts a legacy subtype-less Sleep switch instead of orphaning it', async () => {
    const { platform, accessory, device } = harness({ exposeModeSwitches: true });
    // Pre-fix cached accessories carry a Switch with no subtype at all — the exact
    // shape round-1's bare `addService(S.Switch, label)` used to create.
    const legacy = accessory.addService('Switch', 'Sleep');

    const transport = new FakeTuyaDevice();
    await transport.connect();
    expect(() => new CeilingFanAccessory(platform as never, accessory as never, device as never, transport))
      .not.toThrow();

    const switches = accessory.services.filter(s => s.UUID === 'Switch');
    expect(switches).toHaveLength(1);
    expect(switches[0]).toBe(legacy);
  });

  it('consolidates a legacy switch plus the round-1 subtyped duplicate into one', async () => {
    const { platform, accessory, device } = harness({ exposeModeSwitches: true });
    // Reproduces the live bridge state: the original subtype-less Switch, plus the
    // subtyped one round-1's getServiceById(Switch, 'sleep') added alongside it
    // because it never matched the untyped one.
    accessory.addService('Switch', 'Sleep');
    const subtyped = accessory.addService('Switch', 'Sleep', 'sleep');
    expect(accessory.services.filter(s => s.UUID === 'Switch')).toHaveLength(2);

    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    const switches = accessory.services.filter(s => s.UUID === 'Switch');
    expect(switches).toHaveLength(1);
    expect(switches[0]).toBe(subtyped);
  });

  it('write() rolls back optimistic state and throws SERVICE_COMMUNICATION_FAILURE on a rejected transport write', async () => {
    const { platform, accessory, device, handlers } = harness({ exposeModeSwitches: true });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    vi.spyOn(transport, 'set').mockRejectedValue(new Error('device unreachable'));
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);
    // The device reports its own state first. Rollback restores that confirmed value —
    // never the failed write's optimistic snapshot, which under overlapping writes can
    // hold a value the fan never received.
    transport.emitDps({ [DP.mode]: 'Normal' });

    // Sleep.On's onSet chains write().then(syncModeSwitch); write() now rejects on a
    // failed transport write instead of swallowing the error, so HomeKit reverts the
    // switch instead of showing a value the hardware never took.
    await expect(handlers.get('Sleep.On')?.onSet?.(true)).rejects.toThrow();
    expect(platform.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('write failed'),
      'device unreachable',
    );
    // State was rolled back to its pre-write value (mode stayed Normal, not Sleep).
    expect(handlers.get('Sleep.On')?.onGet?.()).toBe(false);
  });

  it('an older write failing after a newer write already succeeded does not roll back the newer state', async () => {
    // Reproduces: two RotationSpeed commands land close together (e.g. a HomeKit
    // automation immediately followed by a user drag). The older one is still
    // in flight on the wire when the newer one starts, applies its own optimistic
    // state, and succeeds. Only THEN does the older command's write fail. Before
    // version-gating, its rollback unconditionally restored its own pre-write
    // snapshot — wiping out the newer command's already-confirmed success even
    // though the fan genuinely holds the newer value.
    const { platform, accessory, device, handlers } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    let rejectOlder!: (error: unknown) => void;
    const olderSetPromise = new Promise<void>((_, reject) => {
      rejectOlder = reject;
    });
    // Only the very next transport.set() call (the older write's) hangs — the newer
    // write's call falls through to FakeTuyaDevice's normal, immediately-resolving
    // behaviour.
    vi.spyOn(transport, 'set').mockImplementationOnce(() => olderSetPromise);

    const older = handlers.get('Fanv2.RotationSpeed')?.onSet?.(20); // step 1, stuck in flight
    await handlers.get('Fanv2.RotationSpeed')?.onSet?.(60); // step 3, completes first

    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(60);
    expect(transport.state[DP.speed]).toBe(3);

    // Now the older, superseded write finally fails.
    rejectOlder(new Error('device unreachable'));
    await expect(older).rejects.toThrow();

    // The newer, successful value must survive — nothing rolled it back.
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(60);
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
    const { platform, accessory, device, handlers } = harness();
    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    // The fan tells us what it is actually doing: full speed.
    transport.emitDps({ [DP.power]: true, [DP.speed]: 5 });
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(100);

    // The device goes unreachable: the two earlier writes hang on the wire, the third
    // rejects, and the reconciling read cannot get through either.
    vi.spyOn(transport, 'get').mockRejectedValue(new Error('device unreachable'));
    vi.spyOn(transport, 'set')
      .mockImplementationOnce(() => new Promise<void>(() => {})) // step 1 — stuck in flight
      .mockImplementationOnce(() => new Promise<void>(() => {})) // step 2 — stuck in flight
      .mockRejectedValueOnce(new Error('device unreachable')); // step 3 — fails

    void handlers.get('Fanv2.RotationSpeed')?.onSet?.(20);
    void handlers.get('Fanv2.RotationSpeed')?.onSet?.(40);
    await expect(handlers.get('Fanv2.RotationSpeed')?.onSet?.(60)).rejects.toThrow();

    // 40% is the superseded middle command's optimistic value — the fan never saw it.
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet?.()).toBe(100);
    // fails if reverted: the `previous[key]` fallback restores 40 here, publishing a
    // speed the hardware never held.
  });

  it('removes every Sleep switch when exposeModeSwitches is off, not just the subtyped one', async () => {
    const { platform, accessory, device } = harness({ exposeModeSwitches: false });
    accessory.addService('Switch', 'Sleep');
    accessory.addService('Switch', 'Sleep', 'sleep');

    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    expect(accessory.services.filter(s => s.UUID === 'Switch')).toHaveLength(0);
  });

  it('removes a cached Lightbulb service when hasLight is turned off', async () => {
    const { platform, accessory, device } = harness({ hasLight: false });
    accessory.addService('Lightbulb', 'Family Room Fan Light');

    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    expect(accessory.services.filter(s => s.UUID === 'Lightbulb')).toHaveLength(0);
  });
});

describe('accessory information', () => {
  it('reports the package version as the firmware revision', async () => {
    // It was hardcoded '2.0.0', so every release silently reported a stale version to
    // HomeKit until someone remembered to edit a second place. Assert against
    // package.json so a future bump cannot drift again.
    const { createRequire } = await import('node:module');
    const pkg = createRequire(import.meta.url)('../package.json') as { version: string };

    const { platform, accessory, device, setChars } = harness();
    const transport = new FakeTuyaDevice();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    const firmware = setChars.filter(([c]) => c === 'FirmwareRevision').map(([, v]) => v);
    expect(firmware).toContain(pkg.version);
  });

  it('exposes the Fanv2, Lightbulb, and Sleep Switch services and required characteristics with whole-step props', async () => {
    const { platform, accessory, device, handlers } = harness({
      hasLight: true,
      exposeModeSwitches: true,
    });
    const transport = new FakeTuyaDevice();
    await transport.connect();
    new CeilingFanAccessory(platform as never, accessory as never, device as never, transport);

    const serviceUUIDs = accessory.services.map(s => s.UUID);
    expect(serviceUUIDs).toContain('Fanv2');
    expect(serviceUUIDs).toContain('Lightbulb');
    expect(serviceUUIDs).toContain('Switch');

    const sleepSwitch = accessory.services.find(s => s.UUID === 'Switch');
    expect(sleepSwitch?.subtype).toBe('sleep');

    // Fanv2 characteristics
    expect(handlers.get('Fanv2.Active')?.onGet).toBeTypeOf('function');
    expect(handlers.get('Fanv2.Active')?.onSet).toBeTypeOf('function');
    expect(handlers.get('Fanv2.RotationSpeed')?.onGet).toBeTypeOf('function');
    expect(handlers.get('Fanv2.RotationSpeed')?.onSet).toBeTypeOf('function');
    expect(handlers.get('Fanv2.RotationSpeed')?.props).toEqual({
      minValue: 0,
      maxValue: 100,
      minStep: 20,
    });
    expect(handlers.get('Fanv2.RotationDirection')?.onGet).toBeTypeOf('function');
    expect(handlers.get('Fanv2.RotationDirection')?.onSet).toBeTypeOf('function');

    // Lightbulb characteristics
    expect(handlers.get('Family Room Fan Light.On')?.onGet).toBeTypeOf('function');
    expect(handlers.get('Family Room Fan Light.On')?.onSet).toBeTypeOf('function');
    expect(handlers.get('Family Room Fan Light.Brightness')?.onGet).toBeTypeOf('function');
    expect(handlers.get('Family Room Fan Light.Brightness')?.onSet).toBeTypeOf('function');

    // Sleep Switch characteristic
    expect(handlers.get('Sleep.On')?.onGet).toBeTypeOf('function');
    expect(handlers.get('Sleep.On')?.onSet).toBeTypeOf('function');
  });
});
