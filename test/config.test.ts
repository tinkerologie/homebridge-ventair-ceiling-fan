import { describe, expect, it, vi } from 'vitest';
import { DEVICE_ID_RE, parsePlatformConfig } from '../src/config.js';

const log = () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() });

// Fixtures are synthetic. Never paste a real local key into a test file.
const valid = {
  id: 'bf01000000000000000a',
  key: 'x'.repeat(16),
  name: 'Family Room Fan',
};

describe('DEVICE_ID_RE', () => {
  it('matches 16-26 alphanumeric Tuya device IDs including non-hex letters', () => {
    expect(DEVICE_ID_RE.test('a'.repeat(16))).toBe(true);
    expect(DEVICE_ID_RE.test('bf97ae127518bd821b1mdo')).toBe(true);
    expect(DEVICE_ID_RE.test('Z'.repeat(26))).toBe(true);
  });

  it('rejects out-of-range lengths and path-traversal or query-injection payloads', () => {
    expect(DEVICE_ID_RE.test('a'.repeat(15))).toBe(false);
    expect(DEVICE_ID_RE.test('a'.repeat(27))).toBe(false);
    expect(DEVICE_ID_RE.test('../../v1.0/users/all')).toBe(false);
    expect(DEVICE_ID_RE.test('bf01000000000000000a?x=1')).toBe(false);
  });
});

describe('parsePlatformConfig', () => {
  it('accepts a minimal valid device, applies defaults, and returns its raw configured id', () => {
    const { devices, configuredIds } = parsePlatformConfig({ devices: [valid] }, log());
    expect(devices).toHaveLength(1);
    const [d] = devices;
    expect(d.hasLight).toBe(false);
    expect(d.exposeModeSwitches).toBe(false);
    expect(d.version).toBeUndefined(); // absent, not defaulted — see DeviceSchema
    expect(d.ip).toBeUndefined();
    expect(configuredIds).toEqual([valid.id]);
  });

  it('preserves keys containing shell metacharacters', () => {
    const key = 'a`b|c$d<e!f?g\'h';
    expect(key.length).toBe(15);
    const padded = key + 'i';
    const { devices } = parsePlatformConfig({ devices: [{ ...valid, key: padded }] }, log());
    expect(devices[0].key).toBe(padded);
  });

  it('skips one invalid device while retaining its raw id in configuredIds so stale cleanup never unregisters it', () => {
    const l = log();
    const rawDevices = [
      valid,
      { ...valid, id: 'bf02000000000000000a', key: 'too-short' },
      { ...valid, id: 'bf03000000000000000a' },
    ];
    const { devices, configuredIds } = parsePlatformConfig({ devices: rawDevices }, l);
    expect(devices).toHaveLength(2);
    expect(configuredIds).toEqual([
      valid.id,
      'bf02000000000000000a',
      'bf03000000000000000a',
    ]);
    expect(l.warn).toHaveBeenCalledTimes(1);
    expect(l.warn.mock.calls[0].join(' ')).toMatch(/16 characters/);
  });

  it('handles malformed raw entries defensively when extracting configuredIds', () => {
    const l = log();
    const rawDevices = [
      null,
      'not-an-object',
      { id: '', key: 'too-short', name: 'Blank ID Fan' },
      { id: 12345, key: 'too-short', name: 'Numeric ID Fan' },
      { id: 'bf04000000000000000a', key: 'too-short', name: 'Broken Fan' },
    ];
    const { devices, configuredIds } = parsePlatformConfig({ devices: rawDevices }, l);
    expect(devices).toEqual([]);
    expect(configuredIds).toEqual(['bf04000000000000000a']);
    expect(l.warn).toHaveBeenCalledTimes(5);
  });

  it('accepts a real-world alphanumeric (non-hex) device id', () => {
    // Tuya device IDs are alphanumeric, not hex — codetheweb/tuyapi#481 reports ids like
    // this one, containing letters past 'f'. A hex-only rule silently drops every such fan.
    const l = log();
    const nonHex = 'bf97ae127518bd821b1mdo'; // synthetic, 22 alphanumeric chars
    const { devices, configuredIds } = parsePlatformConfig({ devices: [{ ...valid, id: nonHex }] }, l);
    expect(devices).toHaveLength(1);
    expect(devices[0].id).toBe(nonHex);
    expect(configuredIds).toEqual([nonHex]);
    expect(l.warn).not.toHaveBeenCalled();
  });

  it('still rejects an id carrying path-traversal or injection characters', () => {
    const l = log();
    expect(parsePlatformConfig({ devices: [{ ...valid, id: '../../v1.0/users/all' }] }, l).devices).toHaveLength(0);
    expect(parsePlatformConfig({ devices: [{ ...valid, id: 'bf01000000000000000a?x=1' }] }, l).devices).toHaveLength(0);
  });

  it('rejects a second device reusing an already-accepted id', () => {
    // Two entries with the same id generate the same HAP UUID, which surfaced as
    // duplicate fans in the Home app.
    const l = log();
    const { devices } = parsePlatformConfig({ devices: [valid, { ...valid, name: 'Duplicate Fan' }] }, l);
    expect(devices).toHaveLength(1);
    expect(devices[0].name).toBe('Family Room Fan');
    expect(l.warn.mock.calls[0].join(' ')).toMatch(/duplicate/i);
  });

  it('does not let an invalid entry reserve its id against a later valid one', () => {
    // Duplicate tracking must only record ids that actually made it through validation.
    const l = log();
    const { devices } = parsePlatformConfig({ devices: [{ ...valid, key: 'too-short' }, valid] }, l);
    expect(devices).toHaveLength(1);
    expect(devices[0].key).toBe(valid.key);
  });

  it('returns empty devices and configuredIds and warns when devices is missing', () => {
    const l = log();
    expect(parsePlatformConfig({}, l)).toEqual({ devices: [], configuredIds: [] });
    expect(l.warn).toHaveBeenCalled();
  });

  it('rejects an unsupported protocol version', () => {
    const l = log();
    expect(parsePlatformConfig({ devices: [{ ...valid, version: '9.9' }] }, l).devices).toHaveLength(0);
  });

  it('sanitises operator-supplied device names in skip warnings', () => {
    const l = log();
    parsePlatformConfig({ devices: [{ ...valid, key: 'short', name: 'Bad %s\nForged Fan' }] }, l);
    const logged = l.warn.mock.calls[0].join(' ');
    expect(logged).toContain('Bad %%s Forged Fan');
    expect(logged).not.toContain('Bad %s\nForged Fan');
  });

  it('never logs the key', () => {
    const l = log();
    parsePlatformConfig({ devices: [{ ...valid, name: '' }] }, l);
    const logged = JSON.stringify(l.warn.mock.calls);
    expect(logged).not.toContain(valid.key);
  });

  it('never logs the key when the key itself is the invalid field', () => {
    // The case the test above doesn't cover: an invalid NAME never put the key in
    // harm's way in the first place (zod's error only echoes the field that's wrong,
    // and the key was still valid there). Rejecting on a bad KEY is the case that
    // actually risks the key ending up in `zod.prettifyError`'s message.
    const l = log();
    const badKey = 'too-short';
    parsePlatformConfig({ devices: [{ ...valid, key: badKey }] }, l);
    const logged = JSON.stringify(l.warn.mock.calls);
    expect(logged).not.toContain(badKey);
    expect(logged).not.toContain(valid.key);
  });
});
