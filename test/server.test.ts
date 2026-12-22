import { describe, expect, it, vi } from 'vitest';
import { RequestError } from '@homebridge/plugin-ui-utils';
import {
  DISCOVER_TIMEOUT_MS,
  fetchKeys,
  handleKeysRequest,
  registerRoutes,
  validateKeysRequest,
  type CloudFanKey,
  type DiscoveredFan,
  type UiServerLike,
} from '../homebridge-ui/server.js';

const FAN_ID_A = 'bf0000000000000000000a';
const FAN_ID_B = 'bf0000000000000000000b';
const FAN_ID_C = 'bf0000000000000000000c';
const FAN_ID_ALNUM = 'bf000000000000001mdo';

function fakeCloud(byId: Record<string, unknown>) {
  return {
    async getDevice(id: string) {
      const entry = byId[id];
      if (entry instanceof Error) {
        throw entry;
      }
      return entry;
    },
  };
}

function createFakeServer() {
  const routes = new Map<string, (payload?: unknown) => Promise<unknown> | unknown>();
  const server: UiServerLike = {
    onRequest(path, handler) {
      routes.set(path, handler);
    },
  };
  return { server, routes };
}

describe('/keys fetchKeys()', () => {
  it('returns keys for devices that succeeded even when another device fails', async () => {
    const cloud = fakeCloud({
      [FAN_ID_A]: { id: FAN_ID_A, key: 'k1' },
      [FAN_ID_B]: new Error('Tuya API error: device not found'),
      [FAN_ID_C]: { id: FAN_ID_C, key: 'k2' },
    });

    const { devices, failed } = await fetchKeys(cloud, [FAN_ID_A, FAN_ID_B, FAN_ID_C]);

    expect(devices).toEqual([
      { id: FAN_ID_A, key: 'k1' },
      { id: FAN_ID_C, key: 'k2' },
    ]);
    expect(failed).toEqual([{ id: FAN_ID_B, message: 'Tuya API error: device not found' }]);
  });

  it('never lets a raw error object without .message leak an unhelpful blank value', async () => {
    // `.message` is `''` here — not null/undefined — so a `??` fallback (which only
    // triggers on nullish values) lets it straight through and renders a blank error
    // in the UI. Only `typeof failed[0].message === 'string'` was asserted before,
    // which an empty string also satisfies — this rewrite pins the actual, non-blank
    // fallback value so a regression to `??` fails this test.
    const cloud = fakeCloud({ [FAN_ID_A]: Object.assign(new Error(), { message: '' }) });
    const { failed } = await fetchKeys(cloud, [FAN_ID_A]);
    expect(failed[0].id).toBe(FAN_ID_A);
    expect(failed[0].message).toBe('Unknown error');
  });
});

describe('/keys validateKeysRequest()', () => {
  // A malformed payload must never reach TuyaCloud (which starts signing/authenticating
  // requests) at all — every case below must throw before any network call is possible.
  it('accepts a well-formed payload including alphanumeric IDs past hex', () => {
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec', ids: [FAN_ID_A, FAN_ID_ALNUM] })).not.toThrow();
  });

  it('rejects a null or missing body with a RequestError instead of throwing a TypeError on destructure', () => {
    expect(() => validateKeysRequest(null)).toThrow(RequestError);
    expect(() => validateKeysRequest(undefined)).toThrow(RequestError);
    expect(() => validateKeysRequest('not an object')).toThrow(RequestError);
  });

  it('rejects a missing/empty clientId', () => {
    expect(() => validateKeysRequest({ clientId: '', secret: 'sec', ids: [FAN_ID_A] })).toThrow(/clientId/);
    expect(() => validateKeysRequest({ secret: 'sec', ids: [FAN_ID_A] })).toThrow(/clientId/);
  });

  it('rejects a non-string clientId or secret', () => {
    expect(() => validateKeysRequest({ clientId: 123, secret: 'sec', ids: [FAN_ID_A] })).toThrow(/clientId/);
    expect(() => validateKeysRequest({ clientId: 'id', secret: 123, ids: [FAN_ID_A] })).toThrow(/secret/);
  });

  it('rejects a missing/empty secret', () => {
    expect(() => validateKeysRequest({ clientId: 'id', secret: '', ids: [FAN_ID_A] })).toThrow(/secret/);
  });

  it('rejects ids that is missing, empty, not an array, or contains a non-string or empty string', () => {
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec' })).toThrow(/ids/);
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec', ids: [] })).toThrow(/ids/);
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec', ids: FAN_ID_A })).toThrow(/ids/);
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec', ids: [FAN_ID_A, 123] })).toThrow(/ids/);
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec', ids: [FAN_ID_A, ''] })).toThrow(/ids/);
  });

  it.each([
    'short15chars000',
    'too_long_identifier_27chars',
    '../etc/passwd00000',
    `${FAN_ID_A}?q=1`,
    'bf00000000000000000-0a',
  ])('rejects invalid Tuya device ID %p via canonical DEVICE_ID_RE', badId => {
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec', ids: [badId] })).toThrow(RequestError);
    expect(() => validateKeysRequest({ clientId: 'id', secret: 'sec', ids: [badId] })).toThrow(/ids/);
  });

  it('rejects a region outside the set the UI offers, but allows it to be absent', () => {
    // The region selects the Tuya data centre the credentials get signed against —
    // an arbitrary client-supplied string must never reach TuyaCloud.
    const base = { clientId: 'id', secret: 'sec', ids: [FAN_ID_A] };
    expect(() => validateKeysRequest({ ...base, region: 'ru' })).toThrow(/region/);
    expect(() => validateKeysRequest({ ...base, region: '' })).toThrow(/region/);
    expect(() => validateKeysRequest({ ...base, region: 'constructor' })).toThrow(/region/);
    expect(() => validateKeysRequest({ ...base, region: 42 })).toThrow(/region/);
    expect(() => validateKeysRequest({ ...base, region: undefined })).not.toThrow();
    for (const region of ['eu', 'us', 'cn', 'in']) {
      expect(() => validateKeysRequest({ ...base, region })).not.toThrow();
    }
  });
});

describe('/keys handler', () => {
  // The handler used to destructure its payload in the parameter list, so a null or
  // non-object body threw a raw TypeError before validateKeysRequest — the validator
  // that exists precisely for that case — ever ran.
  it.each([null, undefined, 'not an object', 42])('rejects %p with a RequestError, not a TypeError', async body => {
    await expect(handleKeysRequest(body)).rejects.toBeInstanceOf(RequestError);
  });

  it('rejects a bad region before any TuyaCloud instance is constructed', async () => {
    const cloudSpy = vi.fn();
    const body = { clientId: 'id', secret: 'sec', ids: [FAN_ID_A], region: 'nowhere' };
    await expect(handleKeysRequest(body, { TuyaCloud: cloudSpy as never })).rejects.toThrow(/region/);
    expect(cloudSpy).not.toHaveBeenCalled();
  });

  it('rejects an invalid device ID before any TuyaCloud instance is constructed', async () => {
    const cloudSpy = vi.fn();
    const body = { clientId: 'id', secret: 'sec', ids: ['../traversal000000'] };
    await expect(handleKeysRequest(body, { TuyaCloud: cloudSpy as never })).rejects.toThrow(/ids/);
    expect(cloudSpy).not.toHaveBeenCalled();
  });
});

describe('registerRoutes() seam', () => {
  it('registers /discover and returns discovered fans using the configured broadcast window', async () => {
    const found: DiscoveredFan[] = [{ id: FAN_ID_A, ip: '192.0.2.10', version: '3.3' }];
    const discover = vi.fn(async () => found);
    const { server, routes } = createFakeServer();

    registerRoutes(server, { discover });

    const handler = routes.get('/discover');
    expect(handler).toBeTypeOf('function');
    await expect(handler!()).resolves.toEqual(found);
    expect(discover).toHaveBeenCalledWith(DISCOVER_TIMEOUT_MS);
  });

  it('wraps /discover failures in RequestError with the error message', async () => {
    const discover = vi.fn(async () => {
      throw new Error('UDP socket failed');
    });
    const { server, routes } = createFakeServer();

    registerRoutes(server, { discover });

    const handler = routes.get('/discover')!;
    await expect(handler()).rejects.toThrow(RequestError);
    try {
      await handler();
    } catch (error) {
      expect(error).toBeInstanceOf(RequestError);
      expect((error as RequestError).message).toBe('Discovery failed');
      expect((error as RequestError).requestError).toEqual({ message: 'UDP socket failed' });
    }
  });

  it('registers /keys, defaults region to eu, authenticates, and returns fetched + failed fans', async () => {
    const ctorCalls: Array<[string, string, string]> = [];
    const authenticate = vi.fn(async () => {});
    const fanA: CloudFanKey = {
      id: FAN_ID_A,
      name: 'Living Room',
      key: '0123456789abcdef',
      ip: '192.0.2.10',
      online: true,
    };
    const getDevice = vi.fn(async (id: string) => {
      if (id === FAN_ID_A) {
        return fanA;
      }
      throw new Error('device not found');
    });

    class FakeTuyaCloud {
      constructor(clientId: string, secret: string, region: string) {
        ctorCalls.push([clientId, secret, region]);
      }
      authenticate = authenticate;
      getDevice = getDevice;
    }

    const { server, routes } = createFakeServer();
    registerRoutes(server, { TuyaCloud: FakeTuyaCloud });

    const handler = routes.get('/keys');
    expect(handler).toBeTypeOf('function');

    const result = await handler!({
      clientId: 'client-id',
      secret: 'client-secret',
      ids: [FAN_ID_A, FAN_ID_B],
    });

    expect(ctorCalls).toEqual([['client-id', 'client-secret', 'eu']]);
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      devices: [fanA],
      failed: [{ id: FAN_ID_B, message: 'device not found' }],
    });
  });

  it('wraps /keys authentication errors in RequestError without leaking credentials', async () => {
    class FailingAuthCloud {
      async authenticate(): Promise<void> {
        throw new Error('Tuya rejected the Access ID / Secret — check your credentials');
      }
      async getDevice(): Promise<CloudFanKey> {
        throw new Error('should not be called');
      }
    }

    const { server, routes } = createFakeServer();
    registerRoutes(server, { TuyaCloud: FailingAuthCloud });

    const handler = routes.get('/keys')!;
    try {
      await handler({
        clientId: 'my-access-id',
        secret: 'my-super-secret',
        region: 'us',
        ids: [FAN_ID_A],
      });
      expect.unreachable('expected RequestError');
    } catch (error) {
      expect(error).toBeInstanceOf(RequestError);
      expect((error as RequestError).message).toBe('Could not fetch keys');
      expect((error as RequestError).requestError).toEqual({
        message: 'Tuya rejected the Access ID / Secret — check your credentials',
      });
    }
  });
});
