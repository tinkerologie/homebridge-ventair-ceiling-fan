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

  it('skips rollback and authoritative readback when every key of a failed write was superseded by a newer write', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();
    transport.emitDps({ [DP.power]: false, [DP.speed]: 2 });

    let rejectOlder!: (error: Error) => void;
    const olderWrite = new Promise<void>((_, reject) => {
      rejectOlder = reject;
    });
    vi.spyOn(transport, 'set').mockImplementationOnce(() => olderWrite);
    const getSpy = vi.spyOn(transport, 'get');

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    // Older write touches { power, speedStep } and hangs on the wire.
    const olderPromise = manager.setSpeedPercent(20);
    // Newer write touches { power, speedStep } and completes first.
    await manager.setSpeedPercent(80);
    expect(manager.state).toMatchObject({ power: true, speedStep: 4 });
    patches.length = 0;

    // Older write now fails: every key it owned has already been claimed by the newer write.
    rejectOlder(new Error('timeout'));
    await expect(olderPromise).rejects.toThrow('timeout');

    expect(getSpy).not.toHaveBeenCalled();
    expect(manager.state).toMatchObject({ power: true, speedStep: 4 });
    expect(patches).toEqual([]);
  });

  it('reconciles only still-owned keys when a newer write partially overlaps a failed write', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();
    transport.emitDps({ [DP.power]: true, [DP.speed]: 2 });

    let rejectOlder!: (error: Error) => void;
    const olderWrite = new Promise<void>((_, reject) => {
      rejectOlder = reject;
    });
    vi.spyOn(transport, 'set').mockImplementationOnce(() => olderWrite);
    // Authoritative readback reports power=true, speed=5.
    vi.spyOn(transport, 'get').mockResolvedValueOnce({ [DP.power]: true, [DP.speed]: 5 });

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    // Older write claims { power, speedStep } = { true, 1 }.
    const olderPromise = manager.setSpeedPercent(20);
    // Newer write claims ONLY { power } = false and succeeds.
    await manager.setPower(false);
    expect(manager.state).toMatchObject({ power: false, speedStep: 1 });
    patches.length = 0;

    // Older write fails: it still owns speedStep, NOT power.
    rejectOlder(new Error('partial failure'));
    await expect(olderPromise).rejects.toThrow('partial failure');

    // Only speedStep is reconciled from the authoritative read; newer write's power=false survives.
    expect(manager.state).toMatchObject({ power: false, speedStep: 5 });
    expect(patches).toEqual([{ speedStep: 5 }]);
  });

  it('re-checks key ownership after authoritative get() resolves so a concurrent write is never clobbered', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();
    transport.emitDps({ [DP.power]: true, [DP.speed]: 2 });

    let resolveReadback!: (dps: Record<string, number | boolean>) => void;
    const deferredGet = new Promise<Record<string, number | boolean>>(resolve => {
      resolveReadback = resolve;
    });
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('first write failed'));
    vi.spyOn(transport, 'get').mockReturnValueOnce(deferredGet);

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    // First write fails immediately and suspends awaiting transport.get().
    const failedPromise = manager.setSpeedPercent(20);
    await Promise.resolve();

    // While authoritative readback is still in flight, a newer write claims { power, speedStep } and succeeds.
    await manager.setSpeedPercent(100);
    expect(manager.state).toMatchObject({ power: true, speedStep: 5 });
    patches.length = 0;

    // Authoritative readback from the earlier failure finally returns stale step 2.
    resolveReadback({ [DP.power]: false, [DP.speed]: 2 });
    await expect(failedPromise).rejects.toThrow('first write failed');

    // Newer write's state must not be overwritten or notified with stale readback values.
    expect(manager.state).toMatchObject({ power: true, speedStep: 5 });
    expect(patches).toEqual([]);
  });

  it('does not re-notify stale values or record an older speed step when a superseded write resolves late', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();

    let resolveOlder!: () => void;
    const olderWrite = new Promise<void>(resolve => {
      resolveOlder = resolve;
    });
    vi.spyOn(transport, 'set').mockImplementationOnce(() => olderWrite);

    const patches: unknown[] = [];
    const remembered: number[] = [];
    manager.onChange(patch => patches.push(patch));
    manager.onSpeedStepRemembered(step => remembered.push(step));

    const olderPromise = manager.setSpeedPercent(20); // step 1, hangs
    await manager.setSpeedPercent(80); // step 4, succeeds first
    expect(patches).toEqual([{ power: true, speedStep: 4 }]);
    expect(remembered).toEqual([4]);

    patches.length = 0;
    remembered.length = 0;

    resolveOlder();
    await olderPromise;

    expect(manager.state).toMatchObject({ power: true, speedStep: 4 });
    expect(patches).toEqual([]);
    expect(remembered).toEqual([]);
  });

  it('reconciles failed writes from authoritative readback and falls back per-key to lastConfirmed for absent datapoints', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();
    transport.emitDps({ [DP.power]: true, [DP.speed]: 2, [DP.direction]: 'forward' });

    // Authoritative readback reports power=false (differs from both optimistic true and prior lastConfirmed true),
    // omits DP.speed (must fall back to lastConfirmed speedStep=2).
    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('readback mismatch'));
    vi.spyOn(transport, 'get').mockResolvedValueOnce({ [DP.power]: false });

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    await expect(manager.setSpeedPercent(100)).rejects.toThrow('readback mismatch');

    expect(manager.state).toMatchObject({ power: false, speedStep: 2 });
    expect(patches).toEqual([{ power: false, speedStep: 2 }]);
  });

  it('preserves positive Remembered Speed when authoritative readback reports speed step 0', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();
    manager.seedSpeedStep(4);
    transport.emitDps({ [DP.power]: false });

    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(transport, 'get').mockResolvedValueOnce({ [DP.power]: false, [DP.speed]: 0 });

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    await expect(manager.setPower(true)).rejects.toThrow('write failed');

    expect(manager.state).toMatchObject({ power: false, speedStep: 4 });
    expect(patches).toEqual([{ power: false }]);
  });

  it('falls back to lastConfirmed rather than an intermediate superseded optimistic snapshot when readback fails', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();
    // Device confirmed running at step 5.
    transport.emitDps({ [DP.power]: true, [DP.speed]: 5 });

    vi.spyOn(transport, 'get').mockRejectedValue(new Error('device unreachable'));
    vi.spyOn(transport, 'set')
      .mockImplementationOnce(() => new Promise<void>(() => {})) // step 1 stuck in flight
      .mockImplementationOnce(() => new Promise<void>(() => {})) // step 2 stuck in flight
      .mockRejectedValueOnce(new Error('device unreachable')); // step 3 fails

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    void manager.setSpeedPercent(20);
    void manager.setSpeedPercent(40);
    await expect(manager.setSpeedPercent(60)).rejects.toThrow('device unreachable');

    // Must restore step 5 (lastConfirmed), NEVER step 2 (the stuck middle command's optimistic value).
    expect(manager.state).toMatchObject({ power: true, speedStep: 5 });
    expect(patches).toEqual([{ power: true, speedStep: 5 }]);
  });

  it('emits no rollback notification when neither authoritative readback nor lastConfirmed holds a failed key', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();

    vi.spyOn(transport, 'set').mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(transport, 'get').mockRejectedValueOnce(new Error('read failed'));

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    await expect(manager.setDirection('reverse')).rejects.toThrow('write failed');
    expect(patches).toEqual([]);
  });

  it('notifies subscribers exactly once across every command type under echoOnSet write-echo parity', async () => {
    const transport = new FakeTuyaDevice({ echoOnSet: true });
    await transport.connect();
    const log = { debug: vi.fn(), warn: vi.fn() };
    const manager = new FanStateManager({ name: 'Study Fan' }, transport, log);

    const patches: unknown[] = [];
    const remembered: number[] = [];
    manager.onChange(patch => patches.push(patch));
    manager.onSpeedStepRemembered(step => remembered.push(step));

    await manager.setPower(true);
    expect(patches).toEqual([{ power: true, speedStep: 1 }]);
    expect(remembered).toEqual([1]);

    patches.length = 0;
    remembered.length = 0;
    await manager.setSpeedPercent(60);
    expect(patches).toEqual([{ power: true, speedStep: 3 }]);
    expect(remembered).toEqual([3]);

    patches.length = 0;
    remembered.length = 0;
    await manager.setPower(false);
    expect(patches).toEqual([{ power: false }]);
    expect(remembered).toEqual([]);

    patches.length = 0;
    await manager.setDirection('reverse');
    expect(patches).toEqual([{ direction: 'reverse' }]);

    patches.length = 0;
    await manager.setSleepMode(true);
    expect(patches).toEqual([{ mode: 'sleep' }]);

    patches.length = 0;
    await manager.setSleepMode(false);
    expect(patches).toEqual([{ mode: 'normal' }]);

    patches.length = 0;
    await manager.setLightPower(true);
    expect(patches).toEqual([{ lightPower: true }]);

    patches.length = 0;
    await manager.setLightBrightness(45);
    expect(patches).toEqual([{ lightBrightness: 45 }]);

    patches.length = 0;
    await manager.setLight(true, 75);
    expect(patches).toEqual([{ lightPower: true, lightBrightness: 75 }]);
  });

  it('validates seedSpeedStep bounds and ignores late initial refresh after stop()', async () => {
    const { transport, manager } = makeManager();

    for (const invalid of [0, -1, 6, 2.5, '3', null, undefined, Number.NaN]) {
      manager.seedSpeedStep(invalid);
      expect(manager.state.speedStep).toBe(0);
    }

    manager.seedSpeedStep(4);
    expect(manager.state.speedStep).toBe(4);
    // Does not overwrite an already-seeded positive Remembered Speed.
    manager.seedSpeedStep(2);
    expect(manager.state.speedStep).toBe(4);

    // Unknown DPs (like countdown DP 22) and step 0 reports emit zero notifications.
    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));
    transport.emitDps({ [DP.countdown]: 30 });
    transport.emitDps({ [DP.speed]: 0 });
    expect(patches).toEqual([]);
    expect(manager.state.speedStep).toBe(4);

    // Late initial refresh resolution after stop() must not mutate state or notify.
    let resolveRefresh!: (dps: Record<string, number | boolean>) => void;
    vi.spyOn(transport, 'get').mockReturnValueOnce(
      new Promise(resolve => {
        resolveRefresh = resolve;
      }),
    );
    await transport.connect();
    manager.start();
    manager.stop();
    resolveRefresh({ [DP.power]: true, [DP.speed]: 5 });
    await Promise.resolve();

    expect(manager.state.power).toBe(false);
    expect(manager.state.speedStep).toBe(4);
    expect(patches).toEqual([]);
  });

  it('re-applies still-owned unnotified keys to state before notifying when a non-matching inbound DP lands mid-write', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();

    let resolveWrite!: () => void;
    vi.spyOn(transport, 'set').mockImplementationOnce(
      () => new Promise<void>(resolve => {
        resolveWrite = resolve;
      }),
    );

    const observations: Array<{ patch: Partial<typeof manager.state>; stateLightPower: boolean }> = [];
    manager.onChange((patch, state) => {
      observations.push({ patch: { ...patch }, stateLightPower: state.lightPower });
    });

    // Write sets optimistic lightPower = true (version 1) and waits for readback confirmation (no echo).
    const writePromise = manager.setLightPower(true);

    // Before readback resolves, a stale/non-matching inbound DP overwrites state.lightPower to false.
    transport.emitDps({ [DP.lightPower]: false });
    expect(manager.state.lightPower).toBe(false);
    observations.length = 0;

    // Transport write resolves via readback poll: state AND patch must both report lightPower = true.
    resolveWrite();
    await writePromise;

    expect(manager.state.lightPower).toBe(true);
    expect(observations).toEqual([{ patch: { lightPower: true }, stateLightPower: true }]);
  });

  it('does not stomp a newer concurrent write when an older write resolves after a non-matching inbound DP', async () => {
    const { transport, manager } = makeManager();
    await transport.connect();

    let resolveOlder!: () => void;
    vi.spyOn(transport, 'set').mockImplementationOnce(
      () => new Promise<void>(resolve => {
        resolveOlder = resolve;
      }),
    );

    // Older write claims lightPower = true (version 1).
    const olderPromise = manager.setLightPower(true);
    // Stale inbound DP arrives.
    transport.emitDps({ [DP.lightPower]: false });
    // Newer write claims lightPower = false (version 2) and completes first.
    await manager.setLightPower(false);

    const patches: unknown[] = [];
    manager.onChange(patch => patches.push(patch));

    // Older write resolves late: must not overwrite version 2's lightPower = false or notify.
    resolveOlder();
    await olderPromise;

    expect(manager.state.lightPower).toBe(false);
    expect(patches).toEqual([]);
  });
});
