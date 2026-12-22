import { describe, expect, it, vi } from 'vitest';
import { sanitizeLogLabel } from '../src/log.js';
import { MatterFanBridge } from '../src/matter.js';
import { FanStateManager } from '../src/state.js';
import { createFakeMatterApi, createTestLogger, FakeTuyaDevice } from './helpers/index.js';

describe('sanitizeLogLabel', () => {
  it('preserves ordinary human-readable fan names', () => {
    expect(sanitizeLogLabel('Family Room Fan')).toBe('Family Room Fan');
    expect(sanitizeLogLabel('  Office 1 Fan  ')).toBe('Office 1 Fan');
  });

  it('neutralises control characters, newlines, and whitespace runs', () => {
    expect(sanitizeLogLabel('Fan\nERROR forged\r\t\x00\x1b[31mred\x7f')).toBe('Fan ERROR forged [31mred');
  });

  it('escapes printf format specifiers so log arguments are never swallowed', () => {
    expect(sanitizeLogLabel('Fan %s\nERROR forged')).toBe('Fan %%s ERROR forged');
    expect(sanitizeLogLabel('100% %d %j')).toBe('100%% %%d %%j');
  });

  it('bounds length to 40 characters without splitting an escaped percent pair', () => {
    const longName = 'A'.repeat(60);
    expect(sanitizeLogLabel(longName)).toBe('A'.repeat(40));

    // 39 chars + '%s' -> 39 chars + '%%s' -> slicing at 40 must not leave a trailing bare '%'
    const boundaryPercent = `${'a'.repeat(39)}%s`;
    const result = sanitizeLogLabel(boundaryPercent);
    expect(result.length).toBeLessThanOrEqual(40);
    expect(result).toBe('a'.repeat(39));

    // 38 chars + '%s' -> 38 chars + '%%s' -> 40 chars ends with an even '%%' pair
    const evenBoundary = `${'a'.repeat(38)}%s`;
    expect(sanitizeLogLabel(evenBoundary)).toBe(`${'a'.repeat(38)}%%`);
  });

  it('falls back to a redacted 6-character id suffix when label is absent or blank', () => {
    const realId = 'bf0000000000000000000a';
    expect(sanitizeLogLabel(undefined, realId)).toBe('…00000a');
    expect(sanitizeLogLabel('   ', realId)).toBe('…00000a');
    expect(sanitizeLogLabel('\u0000\u001f\n', realId)).toBe('…00000a');
    expect(sanitizeLogLabel(undefined, realId)).not.toContain(realId);
  });

  it('falls back to "unknown" when both label and fallback id are unavailable', () => {
    expect(sanitizeLogLabel(undefined)).toBe('unknown');
    expect(sanitizeLogLabel('')).toBe('unknown');
    expect(sanitizeLogLabel('\n\t\x00')).toBe('unknown');
  });

  it('sanitises MatterFanBridge log prefixes on push failures', async () => {
    const matterApi = createFakeMatterApi();
    matterApi.updateAccessoryState.mockRejectedValueOnce(new Error('endpoint busy'));
    const transport = new FakeTuyaDevice();
    const log = createTestLogger();
    const device = {
      id: 'a'.repeat(20),
      key: 'k'.repeat(16),
      name: 'Matter %s\nFORGED',
      hasLight: false,
      exposeModeSwitches: false,
    };
    const stateManager = new FanStateManager(device, transport, log);
    const bridge = new MatterFanBridge(matterApi, device, stateManager, log);

    await bridge.pushState();

    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining('[Matter %%s FORGED]'),
      'endpoint busy',
    );
    const logged = vi.mocked(log.debug).mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain('\n');
  });
});
