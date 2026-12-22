import { describe, expect, it, vi } from 'vitest';

import { DP } from '../src/dps.js';
import { FanStateManager } from '../src/state.js';
import * as deviceModule from '../src/tuya/device.js';
import { createHomebridgeHost, createTestLogger, FakeTuyaDevice } from './helpers/index.js';

describe('FakeTuyaDevice test double', () => {
  it('is excluded from production src/tuya/device exports', () => {
    expect('FakeTuyaDevice' in deviceModule).toBe(false);
  });

  it('records cloned writes and does not echo on set() by default', async () => {
    const transport = new FakeTuyaDevice();
    const seen: Record<string, unknown>[] = [];
    transport.onDps(dps => seen.push(dps));

    const payload = { [DP.power]: true, [DP.speed]: 3 };
    await transport.set(payload);
    payload[DP.speed] = 5;

    expect(transport.writes).toEqual([{ [DP.power]: true, [DP.speed]: 3 }]);
    expect(transport.state).toEqual({ [DP.power]: true, [DP.speed]: 3 });
    expect(seen).toEqual([]);
  });

  it('mirrors confirmed hardware write-echo parity when echoOnSet is enabled', async () => {
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    const seen: Record<string, unknown>[] = [];
    transport.onDps(dps => seen.push(dps));

    await transport.set({ [DP.power]: true, [DP.speed]: 4 });

    expect(seen).toEqual([{ [DP.power]: true, [DP.speed]: 4 }]);
    expect(transport.state).toEqual({ [DP.power]: true, [DP.speed]: 4 });
  });

  it('populates FanStateManager lastConfirmed on confirmed writes when echoOnSet is enabled', async () => {
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    const manager = new FanStateManager({ name: 'Study Fan' }, transport, createTestLogger());

    // First write succeeds and echoes back, establishing lastConfirmed = speedStep 4.
    await manager.setSpeedPercent(80);
    expect(manager.state.speedStep).toBe(4);

    // Next write fails and device readback is unreachable: rollback restores the
    // echoed confirmed value (4) rather than leaving the unconfirmed optimistic value (2).
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('timeout'));
    vi.spyOn(transport, 'get').mockRejectedValueOnce(new Error('unreachable'));

    await expect(manager.setSpeedPercent(40)).rejects.toThrow('timeout');
    expect(manager.state.speedStep).toBe(4);
  });

  it('allows a listener to unsubscribe while emitDps is dispatching', () => {
    const transport = new FakeTuyaDevice();
    const calls: string[] = [];
    let disposeFirst: () => void = () => {};
    disposeFirst = transport.onDps(() => {
      calls.push('first');
      disposeFirst();
    });
    transport.onDps(() => {
      calls.push('second');
    });

    transport.emitDps({ [DP.power]: true });
    transport.emitDps({ [DP.power]: false });

    expect(calls).toEqual(['first', 'second', 'second']);
  });
});

describe('createHomebridgeHost shared test adapter', () => {
  it('exposes Homebridge 2.6 HAP and Matter transport flags and externals-only modes', () => {
    const dual = createHomebridgeHost({
      hapEnabled: true,
      hapExternalsOnly: false,
      matterEnabled: true,
      matterExternalsOnly: true,
    });
    expect(dual.api.isHapEnabled()).toBe(true);
    expect(dual.api.isHapExternalsOnly()).toBe(false);
    expect(dual.api.isMatterEnabled()).toBe(true);
    expect(dual.api.isMatterExternalsOnly()).toBe(true);
    expect(dual.api.matter).toBe(dual.matter);

    const matterOnly = createHomebridgeHost({ hapEnabled: false, matterEnabled: true });
    expect(matterOnly.api.isHapEnabled()).toBe(false);
    expect(matterOnly.api.isMatterEnabled()).toBe(true);

    const legacyPre25 = createHomebridgeHost({ legacyPre25: true, matterEnabled: true });
    expect(legacyPre25.api.isHapEnabled).toBeUndefined();
    expect(legacyPre25.api.isHapExternalsOnly).toBeUndefined();
    expect(legacyPre25.api.isMatterExternalsOnly).toBeUndefined();
    expect(legacyPre25.api.isMatterEnabled()).toBe(true);

    const legacy1x = createHomebridgeHost({ legacy1x: true, matterEnabled: true });
    expect(legacy1x.api.isMatterAvailable).toBeUndefined();
    expect(legacy1x.api.isMatterEnabled).toBeUndefined();
    expect(legacy1x.api.matter).toBeUndefined();
  });

  it('tracks HAP services, characteristics, and Matter cluster state and status errors', async () => {
    const host = createHomebridgeHost({ matterEnabled: true });
    const fixture = host.createAccessory('Living Room Fan', host.api.hap.uuid.generate('fan-1'));

    expect(fixture.getService(host.Service.AccessoryInformation)).toBeDefined();
    const fan = fixture.accessory.addService(host.Service.Fanv2);
    expect(fixture.services.some(s => s.UUID === host.Service.Fanv2.UUID)).toBe(true);
    expect(fan.testCharacteristic(host.Characteristic.ConfiguredName)).toBe(false);
    fan.setCharacteristic(host.Characteristic.ConfiguredName, 'My Fan');
    expect(fan.testCharacteristic(host.Characteristic.ConfiguredName)).toBe(true);

    const matter = host.matter!;
    await matter.registerPlatformAccessories('homebridge-ventair-ceiling-fan', 'VentairSkyfanDC', [
      {
        UUID: 'matter-uuid-1',
        displayName: 'Living Room Fan',
        deviceType: matter.deviceTypes.Fan,
        manufacturer: 'Ventair',
        model: 'Skyfan DC',
        serialNumber: 'a'.repeat(20),
        context: {},
        clusters: { onOff: { onOff: false } },
      },
    ]);
    expect(host.registeredMatterAccessories.has('matter-uuid-1')).toBe(true);

    await matter.updateAccessoryState('matter-uuid-1', matter.clusterNames.OnOff, { onOff: true });
    expect(await matter.getAccessoryState('matter-uuid-1', matter.clusterNames.OnOff)).toEqual({ onOff: true });

    const failure = new matter.status.Failure('write failed');
    expect(matter.status.isMatterProtocolError(failure)).toBe(true);
    expect(failure.code).toBe(1);
  });
});
