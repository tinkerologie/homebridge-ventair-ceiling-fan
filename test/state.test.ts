import { describe, expect, it, vi } from 'vitest';

import { DP } from '../src/dps.js';
import { FanStateManager } from '../src/state.js';
import { FakeTuyaDevice } from './helpers/index.js';

function makeManager() {
  const transport = new FakeTuyaDevice();
  const log = { debug: vi.fn(), warn: vi.fn() };
  const manager = new FanStateManager({ name: 'Family Room Fan' }, transport, log);
  return { transport, log, manager };
}

describe('FanStateManager', () => {
  it('publishes inbound DPs to subscribers and updates state', () => {
    const { transport, manager } = makeManager();
    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    transport.emitDps({ [DP.power]: true, [DP.speed]: 3, [DP.mode]: 'Sleep' });

    expect(manager.state).toMatchObject({
      power: true,
      speedStep: 3,
      mode: 'sleep',
    });
    expect(patches).toEqual([{ power: true, speedStep: 3, mode: 'sleep' }]);
  });

  it('refreshes from transport.get() on connect', async () => {
    const { transport, manager } = makeManager();
    vi.spyOn(transport, 'get').mockResolvedValue({ [DP.power]: true, [DP.speed]: 4 });

    await transport.connect();
    await vi.waitFor(() => expect(manager.state.speedStep).toBe(4));
    expect(manager.state.power).toBe(true);
  });

  it('isolates subscriber errors so one throwing listener never breaks another', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();

    const seen: unknown[] = [];
    manager.onChange(() => {
      throw new Error('listener boom');
    });
    manager.onChange(patch => seen.push(patch));

    await manager.setSpeedPercent(80);
    expect(seen).toEqual([{ power: true, speedStep: 4 }]);
  });

  it('supports unsubscribing via the returned disposer', () => {
    const { transport, manager } = makeManager();
    const seen: unknown[] = [];
    const unsubscribe = manager.onChange(patch => seen.push(patch));

    unsubscribe();
    transport.emitDps({ [DP.power]: true });

    expect(seen).toEqual([]);
  });

  it('keeps remembered speed when failed-write rollback falls back to last confirmed state', async () => {
    const { transport, manager } = makeManager();
    manager.seedSpeedStep(3);
    transport.emitDps({ [DP.power]: false, [DP.speed]: 0 });
    vi.spyOn(transport, 'set').mockRejectedValue(new Error('write failed'));
    vi.spyOn(transport, 'get').mockRejectedValue(new Error('read failed'));

    await expect(manager.setPower(true)).rejects.toThrow('write failed');
    expect(manager.state.power).toBe(false);
    expect(manager.state.speedStep).toBe(3);
  });

  it('start() connects a disconnected transport once and refreshes state on connect', async () => {
    const { transport, manager } = makeManager();
    transport.state = { [DP.power]: false, [DP.speed]: 4 };
    const connectSpy = vi.spyOn(transport, 'connect');

    manager.start();
    manager.start(); // idempotent

    expect(connectSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(manager.state.speedStep).toBe(4));
  });

  it('start() immediately triggers initial refresh when the transport is already connected', async () => {
    const transport = new FakeTuyaDevice();
    transport.state = { [DP.power]: false, [DP.speed]: 5 };
    await transport.connect();
    const log = { debug: vi.fn(), warn: vi.fn() };
    const manager = new FanStateManager({ name: 'Study Fan' }, transport, log);
    const connectSpy = vi.spyOn(transport, 'connect');

    manager.start();
    expect(connectSpy).not.toHaveBeenCalled();

    await manager.setPower(true);
    expect(transport.state[DP.power]).toBe(true);
    expect(transport.state[DP.speed]).toBe(5);
  });

  it('stop() detaches the transport dps listener, disconnects once, and suppresses further updates', () => {
    const { transport, manager } = makeManager();
    const disconnectSpy = vi.spyOn(transport, 'disconnect');
    const seen: unknown[] = [];
    manager.onChange(patch => seen.push(patch));

    manager.start();
    manager.stop();
    manager.stop(); // idempotent

    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Inbound DPs after stop() must not update state or notify listeners
    transport.emitDps({ [DP.power]: true, [DP.speed]: 4 });
    expect(manager.state.power).toBe(false);
    expect(seen).toEqual([]);
  });

  it('start() is a no-op after stop()', () => {
    const { transport, manager } = makeManager();
    const connectSpy = vi.spyOn(transport, 'connect');

    manager.stop();
    manager.start();

    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('setLight writes lightPower and lightBrightness in one atomic transport write', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();
    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    await manager.setLight(true, 65);

    expect(transport.writes).toEqual([{ [DP.lightPower]: true, [DP.lightBrightness]: 65 }]);
    expect(manager.state.lightPower).toBe(true);
    expect(manager.state.lightBrightness).toBe(65);
    expect(patches).toEqual([{ lightPower: true, lightBrightness: 65 }]);
  });

  it('notifies listeners once per write even when transport echoes confirmed datapoints on set', async () => {
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    const log = { debug: vi.fn(), warn: vi.fn() };
    const manager = new FanStateManager({ name: 'Family Room Fan' }, transport, log);
    const patches: unknown[] = [];
    const remembered: number[] = [];
    manager.onChange(patch => patches.push(patch));
    manager.onSpeedStepRemembered(step => remembered.push(step));

    await manager.setSpeedPercent(80);
    expect(patches).toEqual([{ power: true, speedStep: 4 }]);
    expect(remembered).toEqual([4]);

    patches.length = 0;
    await manager.setLight(true, 50);
    expect(patches).toEqual([{ lightPower: true, lightBrightness: 50 }]);
  });

  it('sanitises format specifiers and newlines in fan names before logging', async () => {
    const transport = new FakeTuyaDevice();
    await transport.connect();
    const log = { debug: vi.fn(), warn: vi.fn() };
    const manager = new FanStateManager({ name: 'Fan %s\nFORGED' }, transport, log);

    transport.emitDps({ [DP.power]: true });
    expect(log.debug).toHaveBeenCalledWith('[Fan %%s FORGED] update:', expect.any(String));

    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('offline'));
    await expect(manager.setPower(false)).rejects.toThrow('offline');
    expect(log.warn).toHaveBeenCalledWith('[Fan %%s FORGED] write failed:', 'offline');
  });
});
