import type { MatterAccessory } from 'homebridge';
import { describe, expect, it, vi } from 'vitest';
import { DP } from '../src/dps.js';
import { createHomebridgeHost, type FakeMatterApi, type FakeTuyaDevice } from './helpers/index.js';

vi.mock('../src/tuya/discovery.js', () => ({
  discover: vi.fn().mockResolvedValue([{ id: 'a'.repeat(20), ip: '192.0.2.11', version: '3.3' }]),
}));

// Platform lifecycle tests care about discovery/register/unregister wiring, not accessory
// internals — mocking this out decouples the two, which is also what let one throwing
// accessory be simulated below without needing real HAP service internals.
vi.mock('../src/accessory.js', () => ({
  CeilingFanAccessory: vi.fn(function () {
    return { detach: vi.fn() };
  }),
}));

// Transport construction is what carries the resolved protocol version — mocked with a
// FakeTuyaDevice-backed class so platform tests can assert on constructor options, spy
// on connect/disconnect, and simulate inbound DPs without opening a socket.
vi.mock('../src/tuya/tuyapi.js', async () => {
  const { FakeTuyaDevice: BaseFakeTuyaDevice } = await import('./helpers/fake-tuya-device.js');
  return {
    TuyapiDevice: vi.fn(function () {
      const instance = new BaseFakeTuyaDevice();
      vi.spyOn(instance, 'connect');
      vi.spyOn(instance, 'disconnect');
      vi.spyOn(instance, 'set');
      vi.spyOn(instance, 'get');
      return instance;
    }),
  };
});

const { HomebridgeVentairCeilingFan } = await import('../src/platform.js');
const { CeilingFanAccessory } = await import('../src/accessory.js');
const { TuyapiDevice } = await import('../src/tuya/tuyapi.js');
const { discover } = await import('../src/tuya/discovery.js');
const { matterUuid } = await import('../src/matter.js');

const device = { id: 'a'.repeat(20), key: 'k'.repeat(16), name: 'Family Room Fan' };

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
    serialNumber: uuid,
    context: {},
    clusters,
  };
}

describe('platform lifecycle', () => {
  it('unregisters accessories no longer present in config', async () => {
    const host = createHomebridgeHost();
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);

    const stale = host.createAccessory('Removed Fan', 'uuid-gone').accessory;
    platform.configureAccessory(stale);

    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(host.api.unregisterPlatformAccessories).toHaveBeenCalled());

    const [, , removed] = host.api.unregisterPlatformAccessories.mock.calls[0];
    expect(removed).toEqual([stale]);
  });

  it('registers a configured device that has no cached accessory and tracks it in platform.accessories', async () => {
    const host = createHomebridgeHost();
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(host.api.registerPlatformAccessories).toHaveBeenCalled());

    const uuid = host.api.hap.uuid.generate(device.id);
    const [, , registered] = host.api.registerPlatformAccessories.mock.calls[0];
    expect(platform.accessories.get(uuid)).toBe(registered[0]);
  });

  it('registers nothing when every device is invalid', async () => {
    const host = createHomebridgeHost();
    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, key: 'short' }] }, host.api);
    host.emit('didFinishLaunching');
    expect(host.api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(host.log.warn).toHaveBeenCalled();
  });

  it('sets up remaining devices when one device setup throws', async () => {
    const host = createHomebridgeHost();
    vi.mocked(CeilingFanAccessory).mockImplementationOnce(function () {
      throw new Error('boom');
    });

    const devices = [
      { ...device, id: 'a'.repeat(20), name: 'Broken Fan' },
      { ...device, id: 'b'.repeat(20), name: 'Good Fan' },
    ];
    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(host.api.registerPlatformAccessories).toHaveBeenCalled());

    expect(host.log.error).toHaveBeenCalledWith(expect.stringContaining('Broken Fan'), expect.anything());
    const registered = host.api.registerPlatformAccessories.mock.calls.map(([, , accessories]) => accessories[0].displayName);
    expect(registered).toContain('Good Fan');
    expect(registered).not.toContain('Broken Fan');
  });

  it('unregisters stale accessories even when the configured device list is empty', async () => {
    const host = createHomebridgeHost();
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [] }, host.api);

    const stale = host.createAccessory('Removed Fan', 'uuid-gone').accessory;
    platform.configureAccessory(stale);

    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(host.api.unregisterPlatformAccessories).toHaveBeenCalled());

    const [, , removed] = host.api.unregisterPlatformAccessories.mock.calls[0];
    expect(removed).toEqual([stale]);
  });

  it('keeps the cached accessory of a device whose config failed validation', async () => {
    // parsePlatformConfig() drops an invalid entry from `devices`, but keeps its raw id in `configuredIds` — the
    // user mistyped a key, they did not remove the fan. Unregistering it here would throw
    // away its room, scenes and automations for a typo, which the plugin cannot undo.
    const host = createHomebridgeHost();
    const broken = { ...device, id: 'e'.repeat(20), name: 'Typo Fan', key: 'too-short' };
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [broken] }, host.api);

    const cached = host.createAccessory('Typo Fan', host.api.hap.uuid.generate(broken.id)).accessory;
    platform.configureAccessory(cached);

    await platform.discoverDevices();

    expect(host.api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect(platform.accessories.has(cached.UUID)).toBe(true);
  });

  it('still unregisters a cached accessory whose device was removed from config, alongside an invalid one', async () => {
    const host = createHomebridgeHost();
    const broken = { ...device, id: 'e'.repeat(20), name: 'Typo Fan', key: 'too-short' };
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [broken] }, host.api);

    platform.configureAccessory(host.createAccessory('Typo Fan', host.api.hap.uuid.generate(broken.id)).accessory);
    const gone = host.createAccessory('Removed Fan', 'uuid-gone').accessory;
    platform.configureAccessory(gone);

    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(host.api.unregisterPlatformAccessories).toHaveBeenCalled());

    const [, , removed] = host.api.unregisterPlatformAccessories.mock.calls[0];
    expect(removed).toEqual([gone]);
  });

  it('gives the transport the protocol version discovery reported when config does not set one', async () => {
    const host = createHomebridgeHost();
    vi.mocked(TuyapiDevice).mockClear();
    vi.mocked(discover)
      .mockResolvedValueOnce([{ id: device.id, ip: '192.0.2.11', version: '3.4' }]);

    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(TuyapiDevice).toHaveBeenCalled());

    const [opts] = vi.mocked(TuyapiDevice).mock.calls[0];
    expect(opts.version).toBe('3.4');
    expect(opts.ip).toBe('192.0.2.11');
  });

  it('gives the transport the fan name, so its log lines carry no device id', async () => {
    // Guards the WIRING, not just the getter: dropping `label` here would silently send
    // every transport line back to an id suffix, which unit-testing TuyapiDevice alone
    // cannot catch because those tests inject a label directly.
    const host = createHomebridgeHost();
    vi.mocked(TuyapiDevice).mockClear();

    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(TuyapiDevice).toHaveBeenCalled());

    const [opts] = vi.mocked(TuyapiDevice).mock.calls[0];
    expect(opts.label).toBe(device.name);
  });

  it('lets an explicitly configured version win over the discovered one', async () => {
    const host = createHomebridgeHost();
    vi.mocked(TuyapiDevice).mockClear();
    vi.mocked(discover)
      .mockResolvedValueOnce([{ id: device.id, ip: '192.0.2.11', version: '3.4' }]);

    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, version: '3.3' }] }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(TuyapiDevice).toHaveBeenCalled());

    const [opts] = vi.mocked(TuyapiDevice).mock.calls[0];
    expect(opts.version).toBe('3.3');
  });

  it('still sets up a device with a static ip when discovery throws', async () => {
    const host = createHomebridgeHost();
    vi.mocked(discover).mockRejectedValueOnce(new Error('network down'));

    // resolveAddresses() only calls discover() at all if some device is missing an
    // explicit ip — mix a discovered-address device in alongside the static one so
    // discovery is actually attempted (and fails).
    const staticDevice = { ...device, id: 'c'.repeat(20), name: 'Static IP Fan', ip: '192.0.2.20' };
    const discoveredDevice = { ...device, id: 'd'.repeat(20), name: 'Discovered Fan' };
    new HomebridgeVentairCeilingFan(
      host.log,
      { platform: 'x', devices: [staticDevice, discoveredDevice] },
      host.api,
    );
    host.emit('didFinishLaunching');

    await vi.waitFor(() => expect(host.api.registerPlatformAccessories).toHaveBeenCalled());
    const registered = host.api.registerPlatformAccessories.mock.calls.map(([, , accessories]) => accessories[0].displayName);
    expect(registered).toContain('Static IP Fan');
    expect(host.log.warn).toHaveBeenCalledWith(expect.stringContaining('discovery'), 'network down');
    // The failure was contained — it did not propagate to the top-level catch.
    expect(host.log.error).not.toHaveBeenCalled();
  });

  it('disconnects all active transports when Homebridge emits shutdown', async () => {
    const host = createHomebridgeHost();
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();

    const devices = [
      { ...device, id: 'a'.repeat(20), name: 'Fan One', ip: '192.0.2.10' },
      { ...device, id: 'b'.repeat(20), name: 'Fan Two', ip: '192.0.2.11' },
    ];
    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(tuyapiMock).toHaveBeenCalledTimes(2));

    const instances = tuyapiMock.mock.results.map(r => r.value as { disconnect: ReturnType<typeof vi.fn> });
    host.emit('shutdown');

    for (const instance of instances) {
      expect(instance.disconnect).toHaveBeenCalledTimes(1);
    }
  });

  it('disconnects the transport if accessory setup throws after creating it', async () => {
    const host = createHomebridgeHost();
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();
    vi.mocked(CeilingFanAccessory).mockImplementationOnce(function () {
      throw new Error('setup failed');
    });

    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(host.log.error).toHaveBeenCalled());

    const transport = tuyapiMock.mock.results[0].value as { disconnect: ReturnType<typeof vi.fn> };
    expect(transport.disconnect).toHaveBeenCalledTimes(1);
  });

  it('sanitises format specifiers and newlines in device names when logging platform errors', async () => {
    const host = createHomebridgeHost();
    vi.mocked(CeilingFanAccessory).mockImplementationOnce(function () {
      throw new Error('boom');
    });

    const badNameDevice = { ...device, id: 'a'.repeat(20), name: 'Fan %s\nFORGED', ip: '192.0.2.10' };
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [badNameDevice] }, host.api);
    await platform.discoverDevices();

    expect(host.log.error).toHaveBeenCalledWith(
      expect.stringContaining('Fan %%s FORGED'),
      'boom',
    );
    const logged = host.log.error.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain('\n');
  });
});

describe('Matter platform lifecycle', () => {
  it('registers Matter accessories when Matter is enabled on the bridge', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    host.emit('didFinishLaunching');

    await vi.waitFor(() => expect(matter.registerPlatformAccessories).toHaveBeenCalled());
    const [, , registered] = matter.registerPlatformAccessories.mock.calls[0];
    expect(registered[0]).toMatchObject({
      UUID: matterUuid(device.id),
      displayName: device.name,
    });
  });

  it('re-registers a cached Matter accessory on restart so live handlers are attached', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    platform.configureMatterAccessory(cachedMatterAccessory(matter, matterUuid(device.id), device.name));

    await platform.discoverDevices();
    expect(matter.registerPlatformAccessories).toHaveBeenCalled();
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
  });

  it('unregisters stale Matter accessories removed from config', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    const staleMatter = cachedMatterAccessory(matter, 'stale-matter-uuid', 'Removed Matter Fan');
    platform.configureMatterAccessory(staleMatter);

    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(matter.unregisterPlatformAccessories).toHaveBeenCalled());
    const [, , removed] = matter.unregisterPlatformAccessories.mock.calls[0];
    expect(removed).toEqual([staleMatter]);
  });

  it('keeps a cached Matter accessory whose config entry failed validation', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    const broken = { ...device, id: 'e'.repeat(20), name: 'Typo Matter Fan', key: 'too-short' };
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [broken] }, host.api);

    platform.configureMatterAccessory(cachedMatterAccessory(matter, matterUuid(broken.id), 'Typo Matter Fan'));

    await platform.discoverDevices();
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
  });

  it('keeps a cached Matter accessory and leaves the active HAP fan connected when registerPlatformAccessories rejects transiently', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();
    matter.registerPlatformAccessories.mockRejectedValueOnce(new Error('bridge not ready'));

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    platform.configureMatterAccessory(cachedMatterAccessory(matter, matterUuid(device.id), device.name));

    await platform.discoverDevices();
    expect(host.log.error).toHaveBeenCalledWith(expect.stringContaining('Matter setup failed'), 'bridge not ready');
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect(host.api.registerPlatformAccessories).toHaveBeenCalledTimes(1);

    const transport = tuyapiMock.mock.results[0].value as FakeTuyaDevice;
    expect(transport.disconnect).not.toHaveBeenCalled();
    expect(transport.connect).toHaveBeenCalledTimes(1);

    // Failed Matter bridge was never attached, so inbound DPs do not push to Matter.
    matter.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.power]: true, [DP.speed]: 3 });
    expect(matter.updateAccessoryState).not.toHaveBeenCalled();
  });

  it('stops the state manager when Matter registration rejects in Matter-only mode', async () => {
    const host = createHomebridgeHost({ hapEnabled: false, matterEnabled: true });
    const matter = host.matter!;
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();
    matter.registerPlatformAccessories.mockRejectedValueOnce(new Error('bridge not ready'));

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    await platform.discoverDevices();

    expect(host.log.error).toHaveBeenCalledWith(expect.stringContaining('Matter setup failed'), 'bridge not ready');
    const transport = tuyapiMock.mock.results[0].value as FakeTuyaDevice;
    expect(transport.connect).not.toHaveBeenCalled();
    expect(transport.disconnect).toHaveBeenCalledTimes(1);
  });

  it('attaches Matter state updates only after registerPlatformAccessories resolves and detaches on shutdown', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();

    let resolveRegister!: () => void;
    matter.registerPlatformAccessories.mockImplementationOnce(
      () => new Promise<void>(resolve => {
        resolveRegister = resolve;
      }),
    );

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    const setupPromise = platform.discoverDevices();
    await vi.waitFor(() => expect(matter.registerPlatformAccessories).toHaveBeenCalledTimes(1));

    const transport = tuyapiMock.mock.results[0].value as FakeTuyaDevice;
    // Early DP arrival while registration is still pending must not push to Matter.
    transport.emitDps({ [DP.power]: true, [DP.speed]: 2 });
    expect(matter.updateAccessoryState).not.toHaveBeenCalled();

    resolveRegister();
    await setupPromise;

    // Post-registration DP arrival pushes to Matter.
    matter.updateAccessoryState.mockClear();
    transport.emitDps({ [DP.speed]: 4 });
    expect(matter.updateAccessoryState).toHaveBeenCalledWith(
      matterUuid(device.id),
      'fanControl',
      expect.objectContaining({ percentCurrent: 80, percentSetting: 80 }),
    );

    // Shutdown detaches Matter bridge and stops FanStateManager.
    matter.updateAccessoryState.mockClear();
    host.emit('shutdown');
    expect(transport.disconnect).toHaveBeenCalledTimes(1);
    transport.emitDps({ [DP.power]: false });
    expect(matter.updateAccessoryState).not.toHaveBeenCalled();
  });

  it('catches and logs a rejected Matter unregister instead of an unhandled rejection', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    matter.unregisterPlatformAccessories.mockRejectedValueOnce(new Error('bridge unreachable'));
    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);

    platform.configureMatterAccessory(cachedMatterAccessory(matter, 'stale-matter-uuid', 'Removed Matter Fan'));

    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(matter.unregisterPlatformAccessories).toHaveBeenCalled());
    expect(host.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('stale Matter'),
      'bridge unreachable',
    );
  });
});

describe('Homebridge 2.6 transport gating and Matter-only mode', () => {
  it('runs Matter-only mode cleanly when HAP is disabled, skipping HAP setup and HAP stale cleanup', async () => {
    const host = createHomebridgeHost({ hapEnabled: false, matterEnabled: true });
    const matter = host.matter!;
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();
    vi.mocked(CeilingFanAccessory).mockClear();

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    platform.configureAccessory(host.createAccessory('Stale HAP Fan', 'uuid-hap-stale').accessory);
    const staleMatter = cachedMatterAccessory(matter, 'uuid-matter-stale', 'Stale Matter Fan');
    platform.configureMatterAccessory(staleMatter);

    await platform.discoverDevices();

    expect(CeilingFanAccessory).not.toHaveBeenCalled();
    expect(host.api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(host.api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect(matter.registerPlatformAccessories).toHaveBeenCalledTimes(1);
    expect(matter.unregisterPlatformAccessories).toHaveBeenCalledWith(expect.any(String), expect.any(String), [staleMatter]);

    const transport = tuyapiMock.mock.results[0].value as FakeTuyaDevice;
    expect(transport.connect).toHaveBeenCalledTimes(1);
  });

  it('skips bridged HAP setup and cleanup in HAP externals-only mode while keeping Matter active', async () => {
    const host = createHomebridgeHost({ hapEnabled: true, hapExternalsOnly: true, matterEnabled: true });
    const matter = host.matter!;
    vi.mocked(CeilingFanAccessory).mockClear();

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    platform.configureAccessory(host.createAccessory('Stale HAP Fan', 'uuid-hap-stale').accessory);

    await platform.discoverDevices();

    expect(CeilingFanAccessory).not.toHaveBeenCalled();
    expect(host.api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(host.api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect(matter.registerPlatformAccessories).toHaveBeenCalledTimes(1);
  });

  it('skips bridged Matter setup and cleanup in Matter externals-only mode while keeping HAP active', async () => {
    const host = createHomebridgeHost({ hapEnabled: true, matterEnabled: true, matterExternalsOnly: true });
    const matter = host.matter!;

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    platform.configureMatterAccessory(cachedMatterAccessory(matter, 'uuid-matter-stale', 'Stale Matter Fan'));

    await platform.discoverDevices();

    expect(host.api.registerPlatformAccessories).toHaveBeenCalledTimes(1);
    expect(matter.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'both disabled', options: { hapEnabled: false, matterEnabled: false } },
    { label: 'HAP externals-only and Matter disabled', options: { hapEnabled: true, hapExternalsOnly: true, matterEnabled: false } },
    { label: 'both externals-only', options: { hapEnabled: true, hapExternalsOnly: true, matterEnabled: true, matterExternalsOnly: true } },
  ])('opens zero Tuya transports and logs one warning when neither transport can publish bridged accessories ($label)', async ({ options }) => {
    const host = createHomebridgeHost(options);
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();
    vi.mocked(discover).mockClear();

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    await platform.discoverDevices();

    expect(discover).not.toHaveBeenCalled();
    expect(tuyapiMock).not.toHaveBeenCalled();
    expect(host.api.registerPlatformAccessories).not.toHaveBeenCalled();
    if (host.matter) {
      expect(host.matter.registerPlatformAccessories).not.toHaveBeenCalled();
    }
    expect(host.log.warn).toHaveBeenCalledTimes(1);
  });

  it('stays compatible with Homebridge 1.8 and Homebridge 2.0-2.4 lacking 2.5+ transport flags', async () => {
    const host1x = createHomebridgeHost({ legacy1x: true });
    const platform1x = new HomebridgeVentairCeilingFan(host1x.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host1x.api);
    await platform1x.discoverDevices();
    expect(host1x.api.registerPlatformAccessories).toHaveBeenCalledTimes(1);

    const hostPre25 = createHomebridgeHost({ legacyPre25: true, matterEnabled: true });
    const platformPre25 = new HomebridgeVentairCeilingFan(hostPre25.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, hostPre25.api);
    await platformPre25.discoverDevices();
    expect(hostPre25.api.registerPlatformAccessories).toHaveBeenCalledTimes(1);
    expect(hostPre25.matter!.registerPlatformAccessories).toHaveBeenCalledTimes(1);
  });

  it('seeds Remembered Speed from cached Matter fanControl.percentSetting in Matter-only mode', async () => {
    const host = createHomebridgeHost({ hapEnabled: false, matterEnabled: true });
    const matter = host.matter!;
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    platform.configureMatterAccessory(
      cachedMatterAccessory(matter, matterUuid(device.id), device.name, {
        fanControl: { percentSetting: 80, percentCurrent: 80 },
      }),
    );

    await platform.discoverDevices();

    const registered = host.registeredMatterAccessories.get(matterUuid(device.id))!;
    const transport = tuyapiMock.mock.results[0].value as FakeTuyaDevice;

    // Fan turns on from standstill with no DP 3 reported by hardware -> resumes step 4 (80%).
    await registered.handlers?.onOff?.on?.({}, host.matterContext);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(4);
  });

  it('falls back to Speed Step 1 in Matter-only mode when cached percentSetting is 0 or absent', async () => {
    const host = createHomebridgeHost({ hapEnabled: false, matterEnabled: true });
    const matter = host.matter!;
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] }, host.api);
    platform.configureMatterAccessory(
      cachedMatterAccessory(matter, matterUuid(device.id), device.name, {
        fanControl: { percentSetting: 0, percentCurrent: 0 },
      }),
    );

    await platform.discoverDevices();

    const registered = host.registeredMatterAccessories.get(matterUuid(device.id))!;
    const transport = tuyapiMock.mock.results[0].value as FakeTuyaDevice;

    await registered.handlers?.onOff?.on?.({}, host.matterContext);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(1);
  });

  it('detaches the failed HAP accessory when registerPlatformAccessories throws while Matter succeeds', async () => {
    const host = createHomebridgeHost({ hapEnabled: true, matterEnabled: true });
    const tuyapiMock = vi.mocked(TuyapiDevice);
    tuyapiMock.mockClear();

    const { CeilingFanAccessory: RealCeilingFanAccessory } = await vi.importActual<typeof import('../src/accessory.js')>(
      '../src/accessory.js',
    );
    vi.mocked(CeilingFanAccessory).mockImplementationOnce(function (...args) {
      return new RealCeilingFanAccessory(...args);
    });
    host.api.registerPlatformAccessories.mockImplementationOnce(() => {
      throw new Error('HAP registration failed');
    });

    const platform = new HomebridgeVentairCeilingFan(
      host.log,
      { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] },
      host.api,
    );
    await platform.discoverDevices();

    expect(host.log.error).toHaveBeenCalledWith(expect.stringContaining('HAP setup failed'), 'HAP registration failed');
    const registeredMatter = host.registeredMatterAccessories.get(matterUuid(device.id))!;
    expect(registeredMatter).toBeDefined();

    const transport = tuyapiMock.mock.results[0].value as FakeTuyaDevice;
    await vi.waitFor(() => expect(transport.connected).toBe(true));

    host.api.updatePlatformAccessories.mockClear();
    await registeredMatter.handlers?.fanControl?.percentSettingChange?.(
      { percentSetting: 80, oldPercentSetting: 0 },
      host.matterContext,
    );

    expect(transport.state[DP.speed]).toBe(4);
    expect(host.api.updatePlatformAccessories).not.toHaveBeenCalled();
  });

  it('detaches active HAP accessories on shutdown', async () => {
    const host = createHomebridgeHost({ hapEnabled: true, matterEnabled: false });
    const detachSpy = vi.fn();
    vi.mocked(CeilingFanAccessory).mockImplementationOnce(function () {
      return { detach: detachSpy } as unknown as InstanceType<typeof CeilingFanAccessory>;
    });

    const platform = new HomebridgeVentairCeilingFan(
      host.log,
      { platform: 'x', devices: [{ ...device, ip: '192.0.2.10' }] },
      host.api,
    );
    await platform.discoverDevices();

    host.emit('shutdown');
    expect(detachSpy).toHaveBeenCalledTimes(1);
  });
});
