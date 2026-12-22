import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import registerPlugin from '../src/index.js';
import { HomebridgeVentairCeilingFan } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { createHomebridgeHost } from './helpers/index.js';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

function listTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('plugin entrypoint', () => {
  it('registers HomebridgeVentairCeilingFan under PLATFORM_NAME', () => {
    const host = createHomebridgeHost();
    registerPlugin(host.api);

    expect(host.api.registerPlatform).toHaveBeenCalledTimes(1);
    expect(host.api.registerPlatform).toHaveBeenCalledWith(PLATFORM_NAME, HomebridgeVentairCeilingFan);
  });

  it('uses only type-only imports from homebridge across all production source files', () => {
    // Importing any runtime value from 'homebridge' eagerly loads matter.js (~150 MB),
    // even on bridges with Matter disabled, and breaks installs where homebridge is not
    // resolvable from the plugin's own node_modules tree.
    const runtimeHomebridgeImport = /^\s*import\s+(?!type\b)[^;]*?\bfrom\s+['"]homebridge(?:\/[^'"]*)?['"]/gm;

    for (const file of listTsFiles(SRC_DIR)) {
      const content = readFileSync(file, 'utf8');
      const matches = content.match(runtimeHomebridgeImport) ?? [];
      expect(matches, `${path.relative(SRC_DIR, file)} must not have runtime imports from homebridge`).toEqual([]);
    }
  });
});
