import type { MatterAccessory } from 'homebridge';
import { describe, expect, it, vi } from 'vitest';
import { createHomebridgeHost, type FakeMatterApi } from './helpers/index.js';

vi.mock('../src/tuya/discovery.js', () => ({
  discover: vi.fn().mockResolvedValue([{ id: 'a'.repeat(20), ip: '192.0.2.11', version: '3.3' }]),
}));

// Platform lifecycle tests care about discovery/register/unregister wiring, not accessory
// internals — mocking this out decouples the two, which is also what let one throwing
// accessory be simulated below without needing real HAP service internals.
vi.mock('../src/accessory.js', () => ({
  CeilingFanAccessory: vi.fn(),
}));

// Transport construction is what carries the resolved protocol version — mocked so the
// tests can assert on the options it was handed without opening a socket.
vi.mock('../src/tuya/tuyapi.js', () => ({
  TuyapiDevice: vi.fn(class {
    connected = false;
    connect = vi.fn().mockResolvedValue(undefined);
    disconnect = vi.fn();
    set = vi.fn().mockResolvedValue(undefined);
    get = vi.fn().mockResolvedValue({});
    onDps = vi.fn(() => () => {});
    onConnected = vi.fn();
    onDisconnected = vi.fn();
  }),
}));

const { HomebridgeVentairCeilingFan } = await import('../src/platform.js');
const { CeilingFanAccessory } = await import('../src/accessory.js');
const { TuyapiDevice } = await import('../src/tuya/tuyapi.js');
const { discover } = await import('../src/tuya/discovery.js');
const { matterUuid } = await import('../src/matter.js');

const device = { id: 'a'.repeat(20), key: 'k'.repeat(16), name: 'Family Room Fan' };

function cachedMatterAccessory(matter: FakeMatterApi, uuid: string, displayName: string): MatterAccessory {
  return {
    UUID: uuid,
    displayName,
    deviceType: matter.deviceTypes.Fan,
    manufacturer: 'Ventair',
    model: 'Skyfan DC',
    serialNumber: uuid,
    context: {},
    clusters: {},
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

  it('registers a configured device that has no cached accessory', async () => {
    const host = createHomebridgeHost();
    new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    host.emit('didFinishLaunching');
    await vi.waitFor(() => expect(host.api.registerPlatformAccessories).toHaveBeenCalled());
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
    // parseDevices() drops an invalid entry, but the entry is still IN the config — the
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

  it('keeps a cached Matter accessory when registerPlatformAccessories rejects transiently', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const matter = host.matter!;
    matter.registerPlatformAccessories.mockRejectedValueOnce(new Error('bridge not ready'));

    const platform = new HomebridgeVentairCeilingFan(host.log, { platform: 'x', devices: [device] }, host.api);
    platform.configureMatterAccessory(cachedMatterAccessory(matter, matterUuid(device.id), device.name));

    await platform.discoverDevices();
    expect(host.log.error).toHaveBeenCalledWith(expect.stringContaining('Setup failed'), expect.anything());
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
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
