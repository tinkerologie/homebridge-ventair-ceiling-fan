import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  PROTOCOL_VERSIONS,
  createUiController,
  isValidIpv4,
  type HomebridgeUiHost,
  type PlatformConfig,
  type UiDocumentLike,
  type UiElementLike,
} from '../homebridge-ui/public/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(__dirname, '../homebridge-ui/public/index.html'), 'utf8');

const FAN_ID_A = 'bf0000000000000000000a';
const FAN_ID_B = 'bf0000000000000000000b';
const KEY_A = '0123456789abcdef';
const KEY_NEW = 'fedcba9876543210';

interface FakeTextNode {
  nodeType: 3;
  textContent: string;
}

class FakeElement implements UiElementLike {
  readonly tagName: string;
  readonly children: Array<FakeElement | FakeTextNode> = [];
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(event: { target: FakeElement }) => unknown>>();
  private readonly classes = new Set<string>();
  value = '';
  checked = false;
  disabled = false;

  constructor(tag: string) {
    this.tagName = tag.toLowerCase();
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  set id(val: string) {
    this.attrs.set('id', val);
  }

  get className(): string {
    return [...this.classes].join(' ');
  }

  set className(val: string) {
    this.classes.clear();
    for (const token of val.split(/\s+/).filter(Boolean)) {
      this.classes.add(token);
    }
  }

  readonly classList = {
    add: (...tokens: string[]) => {
      for (const t of tokens) {
        if (t) { this.classes.add(t); }
      }
    },
    remove: (...tokens: string[]) => {
      for (const t of tokens) {
        this.classes.delete(t);
      }
    },
    contains: (token: string) => this.classes.has(token),
  };

  get textContent(): string {
    return this.children.map(c => c.textContent).join('');
  }

  set textContent(val: string) {
    this.children.length = 0;
    if (val) {
      this.children.push({ nodeType: 3, textContent: val });
    }
  }

  setAttribute(name: string, value: string): void {
    if (name === 'class') {
      this.className = value;
      return;
    }
    if (name === 'value') {
      this.value = value;
    }
    this.attrs.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    if (name === 'class') {
      return this.className;
    }
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement | FakeTextNode): void {
    this.children.push(child);
  }

  addEventListener(type: string, handler: (event: { target: FakeElement }) => unknown): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  async trigger(type: string): Promise<void> {
    const list = this.listeners.get(type) ?? [];
    for (const handler of list) {
      await handler({ target: this });
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const matches: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      if (predicate(node)) {
        matches.push(node);
      }
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          walk(child);
        }
      }
    };
    walk(this);
    return matches;
  }

  find(predicate: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(predicate)[0];
  }
}

class FakeDocument implements UiDocumentLike {
  readonly root = new FakeElement('body');

  constructor() {
    const add = (tag: string, id: string, initialValue = '') => {
      const node = new FakeElement(tag);
      node.id = id;
      node.value = initialValue;
      this.root.appendChild(node);
      return node;
    };
    add('div', 'fan-list');
    add('button', 'scan');
    add('span', 'scan-status');
    add('input', 'clientId');
    add('input', 'secret');
    add('select', 'region', 'eu');
    add('button', 'fetch-all');
    add('span', 'fetch-status');
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag);
  }

  createTextNode(text: string): FakeTextNode {
    return { nodeType: 3, textContent: text };
  }

  getElementById(id: string): FakeElement | null {
    return this.root.find(el => el.id === id) ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const tag = selector.toLowerCase();
    return this.root.findAll(el => el.tagName === tag);
  }
}

function createFakeHost(initialConfig: PlatformConfig[] = [{
  platform: 'HomebridgeVentairCeilingFan',
  name: 'Skyfan DC Ceiling Fan',
  devices: [],
}]) {
  let savedConfig: PlatformConfig[] = structuredClone(initialConfig);
  const readyListeners: Array<() => unknown> = [];

  const host: HomebridgeUiHost = {
    getPluginConfig: vi.fn(async () => structuredClone(savedConfig)),
    updatePluginConfig: vi.fn(async (next: PlatformConfig[]) => {
      savedConfig = structuredClone(next);
    }),
    savePluginConfig: vi.fn(async () => {}),
    request: vi.fn(async () => []),
    showSpinner: vi.fn(),
    hideSpinner: vi.fn(),
    addEventListener: vi.fn((event: string, listener: () => unknown) => {
      if (event === 'ready') {
        readyListeners.push(listener);
      }
    }),
    toast: {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
    },
  };

  return {
    host,
    getSavedConfig: () => savedConfig,
    emitReady: async () => {
      for (const fn of readyListeners) {
        await fn();
      }
    },
  };
}

describe('homebridge-ui zero-build browser ESM entrypoint', () => {
  it('loads app.js via <script type="module" src="app.js"> with no inline script body', () => {
    expect(html).toContain('<script type="module" src="app.js"></script>');
    expect(html).not.toMatch(/<script(?:\s[^>]*)?>[\s\S]*\S[\s\S]*<\/script>/);
  });
});

describe('homebridge-ui empty state', () => {
  it('renders accurate empty-state copy without claiming a manual-add form exists below', async () => {
    const doc = new FakeDocument();
    const { host, emitReady } = createFakeHost();
    const ui = createUiController(host, doc);
    ui.mount();
    await emitReady();

    const empty = doc.getElementById('fan-list')!.find(el => el.classList.contains('fan-empty'));
    expect(empty).toBeDefined();
    expect(empty!.textContent).toMatch(/scan/i);
    expect(empty!.textContent).not.toMatch(/manual/i);
  });
});

describe('homebridge-ui setBusy()', () => {
  it('keeps controls disabled until the LAST overlapping operation finishes', () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost();
    const ui = createUiController(host, doc);
    const scanBtn = doc.getElementById('scan')!;

    ui.setBusy(true);
    ui.setBusy(true);
    expect(scanBtn.disabled).toBe(true);
    expect(ui.isBusy()).toBe(true);

    ui.setBusy(false);
    expect(scanBtn.disabled).toBe(true);
    expect(ui.isBusy()).toBe(true);

    ui.setBusy(false);
    expect(scanBtn.disabled).toBe(false);
    expect(ui.isBusy()).toBe(false);
  });

  it('never drops below zero, so a stray release cannot leave everything permanently disabled', () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost();
    const ui = createUiController(host, doc);
    const scanBtn = doc.getElementById('scan')!;

    ui.setBusy(false);
    ui.setBusy(false);
    expect(scanBtn.disabled).toBe(false);

    ui.setBusy(true);
    expect(scanBtn.disabled).toBe(true);
    ui.setBusy(false);
    expect(scanBtn.disabled).toBe(false);
  });
});

describe('homebridge-ui persist()', () => {
  it('surfaces an error toast, reports failure to the caller, and does not show success when saving rejects', async () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost();
    vi.mocked(host.getPluginConfig).mockRejectedValue(new Error('IPC channel closed'));
    const ui = createUiController(host, doc);

    await expect(ui.persist('Saved')).resolves.toBe(false);

    expect(host.toast.error).toHaveBeenCalledWith('IPC channel closed', 'Save failed');
    expect(host.toast.success).not.toHaveBeenCalled();
  });

  it('shows success and no error, and reports success to the caller, when saving succeeds', async () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost();
    const ui = createUiController(host, doc);

    await expect(ui.persist('Saved')).resolves.toBe(true);

    expect(host.toast.success).toHaveBeenCalledWith('Saved');
    expect(host.toast.error).not.toHaveBeenCalled();
  });

  it('re-syncs to the last actually-saved config on a rejected save, rolling back optimistic mutations', async () => {
    const doc = new FakeDocument();
    const savedConfig: PlatformConfig[] = [{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Living Room', key: KEY_A, hasLight: false, exposeModeSwitches: false }],
    }];
    const { host } = createFakeHost(savedConfig);
    vi.mocked(host.getPluginConfig).mockImplementation(async () => structuredClone(savedConfig));
    vi.mocked(host.savePluginConfig).mockRejectedValueOnce(new Error('disk full'));

    const ui = createUiController(host, doc);
    await ui.loadConfig();

    const list = doc.getElementById('fan-list')!;
    const lightCheckbox = list.find(el => el.tagName === 'input' && el.getAttribute('type') === 'checkbox')!;
    lightCheckbox.checked = true;
    await lightCheckbox.trigger('change');

    expect(host.toast.error).toHaveBeenCalledWith('disk full', 'Save failed');
    const reloadedCheckbox = list.find(el => el.tagName === 'input' && el.getAttribute('type') === 'checkbox')!;
    expect(reloadedCheckbox.checked).toBe(false);
  });
});

describe('homebridge-ui scan() and badges', () => {
  it('shows "Configured" before any scan has run', async () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A }],
    }]);
    const ui = createUiController(host, doc);
    await ui.loadConfig();

    const badge = doc.getElementById('fan-list')!.find(el => el.classList.contains('badge'))!;
    expect(badge.textContent).toBe('Configured');
  });

  it('warns only when a scan that saw other fans missed this one, and preserves that warning across a zero-result scan', async () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A }],
    }]);
    vi.mocked(host.request)
      .mockResolvedValueOnce([{ id: FAN_ID_B, ip: '192.0.2.11', version: '3.3' }])
      .mockResolvedValueOnce([]);

    const ui = createUiController(host, doc);
    await ui.loadConfig();

    await ui.scan();
    const badgesAfterA = doc.getElementById('fan-list')!.findAll(el => el.classList.contains('badge'));
    expect(badgesAfterA[0].textContent).toBe('Not found on network');
    expect(badgesAfterA[1].textContent).toBe('Not configured');

    await ui.scan();
    expect(doc.getElementById('scan-status')!.textContent).toMatch(/left unchanged/);
    const badgesAfterB = doc.getElementById('fan-list')!.findAll(el => el.classList.contains('badge'));
    expect(badgesAfterB[0].textContent).toBe('Not found on network');
  });

  it('does not warn when the first scan finds nothing at all', async () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A }],
    }]);
    vi.mocked(host.request).mockResolvedValueOnce([]);

    const ui = createUiController(host, doc);
    await ui.loadConfig();
    await ui.scan();

    const badge = doc.getElementById('fan-list')!.find(el => el.classList.contains('badge'))!;
    expect(badge.textContent).toBe('Configured');
  });

  it('handles non-array /discover responses safely without throwing or clearing prior scan warnings', async () => {
    const doc = new FakeDocument();
    const { host } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A }],
    }]);
    vi.mocked(host.request)
      .mockResolvedValueOnce([{ id: FAN_ID_B, ip: '192.0.2.11', version: '3.3' }])
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ unexpected: true });

    const ui = createUiController(host, doc);
    await ui.loadConfig();

    await ui.scan();
    expect(doc.getElementById('fan-list')!.findAll(el => el.classList.contains('badge'))[0].textContent)
      .toBe('Not found on network');

    vi.mocked(host.toast.error).mockClear();
    await ui.scan();
    expect(host.toast.error).not.toHaveBeenCalled();
    expect(ui.isBusy()).toBe(false);
    expect(doc.getElementById('fan-list')!.findAll(el => el.classList.contains('badge'))[0].textContent)
      .toBe('Not found on network');

    await ui.scan();
    expect(host.toast.error).not.toHaveBeenCalled();
    expect(ui.isBusy()).toBe(false);
  });

  it('omits malformed UDP broadcast ip and unsupported version when adding a discovered fan to config', async () => {
    const doc = new FakeDocument();
    const { host, getSavedConfig } = createFakeHost();
    vi.mocked(host.request).mockResolvedValueOnce([
      { id: FAN_ID_A, ip: '192.0.2.999', version: '9.9' },
      { id: FAN_ID_B, ip: '192.0.2.25', version: '3.5' },
    ]);

    const ui = createUiController(host, doc);
    await ui.loadConfig();
    await ui.scan();

    const list = doc.getElementById('fan-list')!;
    const addButtons = list.findAll(el => el.tagName === 'button' && el.textContent === 'Add to config');
    expect(addButtons).toHaveLength(2);

    await addButtons[0].trigger('click');
    const savedMalformed = getSavedConfig()[0].devices?.find(d => d.id === FAN_ID_A);
    expect(savedMalformed).toBeDefined();
    expect(savedMalformed).not.toHaveProperty('ip');
    expect(savedMalformed).not.toHaveProperty('version');

    const remainingAddBtn = list.find(el => el.tagName === 'button' && el.textContent === 'Add to config')!;
    await remainingAddBtn.trigger('click');
    const savedValid = getSavedConfig()[0].devices?.find(d => d.id === FAN_ID_B);
    expect(savedValid).toMatchObject({ id: FAN_ID_B, ip: '192.0.2.25', version: '3.5' });
  });
});

describe('homebridge-ui Advanced settings: IPv4 validation', () => {
  it.each([
    ['0.0.0.0', true],
    ['192.0.2.1', true],
    ['255.255.255.255', true],
    ['192.0.2.254', true],
    ['', false],
    ['192.0.2.256', false],
    ['192.0.2.999', false],
    ['192.0.2', false],
    ['192.0.2.1.1', false],
    ['192.0.02.1', false],
    ['192.0.2.1:6668', false],
    ['192.0.2.1/24', false],
    ['not-an-ip', false],
    ['::1', false],
  ])('isValidIpv4(%p) === %s', (input, expected) => {
    expect(isValidIpv4(input)).toBe(expected);
  });

  it('blocks saving invalid IPv4 with inline + toast feedback and leaves stored IP untouched', async () => {
    const doc = new FakeDocument();
    const { host, getSavedConfig } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A, ip: '192.0.2.10' }],
    }]);
    const ui = createUiController(host, doc);
    await ui.loadConfig();

    const list = doc.getElementById('fan-list')!;
    const ipInput = list.find(el => el.tagName === 'input' && el.getAttribute('placeholder') === 'Auto')!;
    ipInput.value = '192.0.2.999';
    await ipInput.trigger('change');

    expect(host.updatePluginConfig).not.toHaveBeenCalled();
    expect(host.savePluginConfig).not.toHaveBeenCalled();
    expect(host.toast.error).toHaveBeenCalledWith(expect.stringMatching(/IPv4/i), 'Lounge');
    expect(ipInput.getAttribute('aria-invalid')).toBe('true');
    const errorId = ipInput.getAttribute('aria-describedby');
    expect(errorId).toBeTruthy();
    const errorNode = doc.getElementById(errorId!)!;
    expect(errorNode.textContent).toMatch(/IPv4/i);
    expect(getSavedConfig()[0].devices?.[0].ip).toBe('192.0.2.10');

    // Editing again clears the inline error state immediately.
    ipInput.value = '192.0.2.42';
    await ipInput.trigger('input');
    expect(ipInput.getAttribute('aria-invalid')).toBe('false');
    expect(errorNode.textContent).toBe('');
  });

  it('saves valid IPv4 and allows clearing back to auto-discovery with an empty string', async () => {
    const doc = new FakeDocument();
    const { host, getSavedConfig } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A }],
    }]);
    const ui = createUiController(host, doc);
    await ui.loadConfig();

    const list = doc.getElementById('fan-list')!;
    const ipInput = list.find(el => el.tagName === 'input' && el.getAttribute('placeholder') === 'Auto')!;

    ipInput.value = ' 192.0.2.42 ';
    await ipInput.trigger('change');
    expect(getSavedConfig()[0].devices?.[0].ip).toBe('192.0.2.42');

    ipInput.value = '   ';
    await ipInput.trigger('change');
    expect(getSavedConfig()[0].devices?.[0]).not.toHaveProperty('ip');

    // A rejected save rolls back the Pinned IP input to the last actually-saved value.
    const snapshotBeforeFail = structuredClone(getSavedConfig());
    vi.mocked(host.getPluginConfig).mockImplementation(async () => structuredClone(snapshotBeforeFail));
    vi.mocked(host.savePluginConfig).mockRejectedValueOnce(new Error('disk full'));
    ipInput.value = '192.0.2.99';
    await ipInput.trigger('change');
    const reloadedIpInput = doc.getElementById('fan-list')!
      .find(el => el.tagName === 'input' && el.getAttribute('placeholder') === 'Auto')!;
    expect(reloadedIpInput.value).toBe('');
  });
});

describe('homebridge-ui Advanced settings: Protocol version selector', () => {
  it('exposes Auto + 3.1..3.5, persists explicit selections, deletes version on Auto, and rolls back on failure', async () => {
    expect(PROTOCOL_VERSIONS).toEqual(['3.1', '3.2', '3.3', '3.4', '3.5']);

    const doc = new FakeDocument();
    const { host, getSavedConfig } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A, version: '3.3' }],
    }]);
    const ui = createUiController(host, doc);
    await ui.loadConfig();

    const list = doc.getElementById('fan-list')!;
    const select = list.find(el => el.tagName === 'select')!;
    expect(select).toBeDefined();
    expect(select.value).toBe('3.3');
    const optionValues = select.findAll(el => el.tagName === 'option').map(o => o.getAttribute('value'));
    expect(optionValues).toEqual(['', '3.1', '3.2', '3.3', '3.4', '3.5']);

    // Selecting an explicit version persists it.
    select.value = '3.5';
    await select.trigger('change');
    expect(getSavedConfig()[0].devices?.[0].version).toBe('3.5');

    // Selecting Auto ("") deletes device.version so discovery decides.
    select.value = '';
    await select.trigger('change');
    expect(getSavedConfig()[0].devices?.[0]).not.toHaveProperty('version');

    // A rejected save rolls back the selector to the last saved value ("").
    const snapshotBeforeFail = structuredClone(getSavedConfig());
    vi.mocked(host.getPluginConfig).mockImplementation(async () => structuredClone(snapshotBeforeFail));
    vi.mocked(host.savePluginConfig).mockRejectedValueOnce(new Error('save failed'));

    select.value = '3.4';
    await select.trigger('change');
    const reloadedSelect = doc.getElementById('fan-list')!.find(el => el.tagName === 'select')!;
    expect(reloadedSelect.value).toBe('');
  });
});

describe('homebridge-ui key-replacement and cloud-fetch flows', () => {
  it('keeps existing device.key intact while Replace is open and preserves draft on failed save', async () => {
    const doc = new FakeDocument();
    const { host, getSavedConfig } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A, hasLight: false, exposeModeSwitches: false }],
    }]);
    const ui = createUiController(host, doc);
    await ui.loadConfig();

    const list = doc.getElementById('fan-list')!;
    const replaceBtn = list.find(el => el.tagName === 'button' && el.textContent === 'Replace')!;
    await replaceBtn.trigger('click');

    // An unrelated toggle while Replace is open must NOT wipe the stored key.
    const lightToggle = list.find(el => el.tagName === 'input' && el.getAttribute('type') === 'checkbox')!;
    lightToggle.checked = true;
    await lightToggle.trigger('change');
    expect(getSavedConfig()[0].devices?.[0].key).toBe(KEY_A);

    // Entering an invalid key length rejects without saving.
    const keyInput = list.find(el => el.tagName === 'input' && el.getAttribute('type') === 'password')!;
    keyInput.value = 'short';
    await keyInput.trigger('input');
    const saveKeyBtn = list.find(el => el.tagName === 'button' && el.textContent === 'Save')!;
    vi.mocked(host.savePluginConfig).mockClear();
    await saveKeyBtn.trigger('click');
    expect(host.savePluginConfig).not.toHaveBeenCalled();
    expect(host.toast.error).toHaveBeenCalledWith('Local keys are exactly 16 characters', 'Lounge');

    // Valid 16-char replacement key when save rejects keeps the draft AND preserves old key.
    const snapshotBeforeFail = structuredClone(getSavedConfig());
    vi.mocked(host.getPluginConfig).mockImplementation(async () => structuredClone(snapshotBeforeFail));
    vi.mocked(host.savePluginConfig).mockRejectedValueOnce(new Error('disk full'));

    keyInput.value = KEY_NEW;
    await keyInput.trigger('input');
    await saveKeyBtn.trigger('click');

    const keyInputAfterFail = list.find(el => el.tagName === 'input' && el.getAttribute('type') === 'password')!;
    expect(keyInputAfterFail.value).toBe(KEY_NEW);
    expect(snapshotBeforeFail[0].devices?.[0].key).toBe(KEY_A);

    // Retrying when save succeeds commits KEY_NEW, clears draft, and returns to "✓ Key set".
    let liveConfig = structuredClone(snapshotBeforeFail);
    vi.mocked(host.getPluginConfig).mockImplementation(async () => structuredClone(liveConfig));
    vi.mocked(host.updatePluginConfig).mockImplementation(async next => { liveConfig = structuredClone(next); });
    vi.mocked(host.savePluginConfig).mockResolvedValue(undefined);

    const retrySaveBtn = list.find(el => el.tagName === 'button' && el.textContent === 'Save')!;
    await retrySaveBtn.trigger('click');
    expect(liveConfig[0].devices?.[0].key).toBe(KEY_NEW);
    expect(list.find(el => el.textContent === '✓ Key set')).toBeDefined();
  });

  it('fetches cloud keys, clears the secret input afterwards, and handles partial failures', async () => {
    const doc = new FakeDocument();
    const { host, getSavedConfig } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [
        { id: FAN_ID_A, name: 'Lounge', key: '' },
        { id: FAN_ID_B, name: 'Bedroom', key: '' },
      ],
    }]);
    vi.mocked(host.request).mockResolvedValueOnce({
      devices: [{ id: FAN_ID_A, key: KEY_NEW }],
      failed: [{ id: FAN_ID_B, message: 'device not found' }],
    });

    const ui = createUiController(host, doc);
    await ui.loadConfig();

    doc.getElementById('clientId')!.value = 'access-id';
    doc.getElementById('secret')!.value = 'top-secret';
    doc.getElementById('region')!.value = 'us';

    await ui.fetchKeysFor([FAN_ID_A, FAN_ID_B]);

    expect(host.request).toHaveBeenCalledWith('/keys', {
      clientId: 'access-id',
      secret: 'top-secret',
      region: 'us',
      ids: [FAN_ID_A, FAN_ID_B],
    });
    expect(doc.getElementById('secret')!.value).toBe('');
    expect(getSavedConfig()[0].devices?.[0].key).toBe(KEY_NEW);
    expect(host.toast.warning).toHaveBeenCalledWith('Bedroom: device not found', 'Some fans could not be fetched');
    expect(doc.getElementById('fetch-status')!.textContent).toBe('Updated 1 key(s); 1 failed.');
  });

  it('exits Replace mode on Cancel without mutating the stored key and adds discovered fans via Add to config', async () => {
    const doc = new FakeDocument();
    const { host, getSavedConfig } = createFakeHost([{
      platform: 'HomebridgeVentairCeilingFan',
      name: 'Skyfan DC Ceiling Fan',
      devices: [{ id: FAN_ID_A, name: 'Lounge', key: KEY_A }],
    }]);
    vi.mocked(host.request).mockResolvedValueOnce([{ id: FAN_ID_B, ip: '192.0.2.20', version: '3.4' }]);

    const ui = createUiController(host, doc);
    await ui.loadConfig();

    const list = doc.getElementById('fan-list')!;
    await list.find(el => el.tagName === 'button' && el.textContent === 'Replace')!.trigger('click');
    await list.find(el => el.tagName === 'button' && el.textContent === 'Cancel')!.trigger('click');
    expect(list.find(el => el.textContent === '✓ Key set')).toBeDefined();
    expect(getSavedConfig()[0].devices?.[0].key).toBe(KEY_A);

    await ui.scan();
    await list.find(el => el.tagName === 'button' && el.textContent === 'Add to config')!.trigger('click');
    expect(getSavedConfig()[0].devices?.map(d => d.id)).toEqual([FAN_ID_A, FAN_ID_B]);
    expect(getSavedConfig()[0].devices?.[1].version).toBe('3.4');
  });
});
