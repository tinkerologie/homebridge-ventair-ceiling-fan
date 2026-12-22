const DEFAULT_PLATFORM_NAME = 'Skyfan DC Ceiling Fan';
const DEFAULT_PLATFORM_ALIAS = 'HomebridgeVentairCeilingFan';

/**
 * Supported Tuya LAN protocol versions, aligned with `PROTOCOL_VERSIONS` in `src/config.ts`
 * and `config.schema.json`.
 */
export const PROTOCOL_VERSIONS = Object.freeze(['3.1', '3.2', '3.3', '3.4', '3.5']);

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}$/;

/**
 * Strictly validates a dotted-quad IPv4 address (four 0–255 decimal octets without
 * leading zeros, ports, CIDR masks, or whitespace), matching `z.ipv4()` in `src/config.ts`.
 */
export function isValidIpv4(value) {
  return typeof value === 'string' && IPV4_RE.test(value);
}

/**
 * Creates the custom Homebridge UI controller bound to a host and document.
 * Exported as a factory so Vitest imports this browser ESM module directly against
 * lightweight stubs with zero bundler, zero string slicing, and zero `eval`.
 */
export function createUiController(homebridge, document, options = {}) {
  const confirmFn = options.confirm ?? (typeof confirm === 'function' ? confirm : () => true);

  // ---- state -------------------------------------------------------------
  // `discovered`: every fan ever seen by a scan this session, keyed by id — used
  // to offer "Add" for fans found but not configured. Never cleared, only merged.
  const discovered = new Map();
  // `lastScanIds`: ids seen in the MOST RECENT scan, used only for the "Not found on
  // network" badge on already-configured fans. A miss here never removes a fan.
  let lastScanIds = null;
  let platform = { platform: DEFAULT_PLATFORM_ALIAS, name: DEFAULT_PLATFORM_NAME, devices: [] };
  // Reference count, not a boolean flag: with two overlapping operations (a scan and
  // a cloud fetch, say), the first one to finish must not re-enable buttons while the
  // second is still running.
  let busyDepth = 0;
  // Fans the user has clicked "Replace" on. UI-only — never mutates device.key, so an
  // unrelated persist() can't write a blank key and take the fan offline.
  const replacing = new Set();
  // Half-typed local keys, by device id. A failed save re-renders the row, which builds
  // a brand-new input — without this the user's key vanishes and they have to go and
  // find it again. Cleared only once the key is actually saved.
  const draftKeys = new Map();

  function isBusy() {
    return busyDepth > 0;
  }

  // ---- helpers -----------------------------------------------------------
  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') { node.className = v; }
      else if (k.startsWith('on') && typeof v === 'function') { node.addEventListener(k.slice(2), v); }
      else if (v !== undefined && v !== null) { node.setAttribute(k, v); }
    }
    for (const child of [].concat(children)) {
      if (child === undefined || child === null) { continue; }
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function setBusy(value) {
    busyDepth = Math.max(0, busyDepth + (value ? 1 : -1));
    const disabled = busyDepth > 0;
    document.querySelectorAll('button').forEach(b => { b.disabled = disabled; });
  }

  // Returns true only once the save is actually confirmed by Homebridge — every caller
  // that mutates `platform`/`device` before calling this MUST check the return value.
  async function persist(message) {
    setBusy(true);
    try {
      const config = await homebridge.getPluginConfig();
      const rest = config.slice(1);
      await homebridge.updatePluginConfig([platform, ...rest]);
      await homebridge.savePluginConfig();
      homebridge.toast.success(message || 'Saved');
      return true;
    } catch (e) {
      homebridge.toast.error(e?.message || 'Could not save your change', 'Save failed');
      // Re-sync `platform` to whatever was last actually saved, so the caller's
      // optimistic (now-known-unsaved) mutation doesn't keep diverging from reality —
      // the caller is expected to renderAll() after a failed persist() to reflect this.
      try {
        const reloaded = await homebridge.getPluginConfig();
        platform = reloaded[0] ?? platform;
        platform.devices = platform.devices || [];
      } catch {
        // Nothing better to fall back to — the in-memory object stays as-is, but the
        // `false` return below still guarantees no caller reports success.
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  // ---- rendering (DOM nodes + textContent only — device data is untrusted LAN input) --
  function badgeFor(device) {
    // No scan run yet, or the fan was seen in the most recent scan: just "Configured".
    // Only a scan that ran and did NOT see this fan gets the warning badge — the fan
    // itself is never touched either way.
    // A scan that found NOTHING is excluded: that is evidence the scan could not hear
    // broadcasts (Docker bridge, AP client isolation, a VLAN that drops them), not
    // evidence that every configured fan is offline.
    if (lastScanIds !== null && lastScanIds.size > 0 && !lastScanIds.has(device.id)) {
      return el('span', { class: 'badge bg-warning text-dark' }, 'Not found on network');
    }
    return el('span', { class: 'badge bg-success' }, 'Configured');
  }

  // Homebridge ships its own themed control, `.hb-uix-switch`. Its stylesheet colours
  // the checked state per accent for every theme it offers. Use the native control.
  function toggle(device, prop, label) {
    const input = el('input', {
      type: 'checkbox',
      onchange: async e => {
        device[prop] = e.target.checked;
        if (!(await persist())) { renderAll(); }
      },
    });
    input.checked = Boolean(device[prop]);
    return el('label', { class: 'hb-uix-switch fan-toggle' }, [
      label,
      input,
      el('span', { class: 'hb-uix-slider hb-uix-round' }),
    ]);
  }

  function configuredRow(device, rowIndex) {
    const ipInputId = `fan-ip-${rowIndex}`;
    const ipErrorId = `fan-ip-error-${rowIndex}`;
    const versionInputId = `fan-version-${rowIndex}`;

    const nameInput = el('input', {
      class: 'form-control form-control-sm fan-name',
      value: device.name,
      onchange: async e => {
        device.name = e.target.value;
        if (!(await persist())) { renderAll(); }
      },
    });
    nameInput.value = device.name;

    const ipError = el('span', {
      id: ipErrorId,
      class: 'small text-danger fan-ip-error',
      role: 'alert',
    });

    const clearIpError = () => {
      ipInput.setAttribute('aria-invalid', 'false');
      ipInput.removeAttribute?.('aria-describedby');
      ipInput.classList?.remove?.('is-invalid');
      ipError.textContent = '';
    };

    const ipInput = el('input', {
      id: ipInputId,
      class: 'form-control form-control-sm',
      placeholder: 'Auto',
      'aria-invalid': 'false',
      autocorrect: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      oninput: () => { clearIpError(); },
      onchange: async e => {
        const value = e.target.value.trim();
        if (value && !isValidIpv4(value)) {
          const message = 'Enter a valid IPv4 address or leave blank to discover automatically.';
          ipInput.setAttribute('aria-invalid', 'true');
          ipInput.setAttribute('aria-describedby', ipErrorId);
          ipInput.classList?.add?.('is-invalid');
          ipError.textContent = message;
          homebridge.toast.error(message, device.name);
          return;
        }
        clearIpError();
        if (value) { device.ip = value; } else { delete device.ip; }
        if (!(await persist())) { renderAll(); }
      },
    });
    ipInput.value = device.ip || '';

    const versionSelect = el('select', {
      id: versionInputId,
      class: 'form-control form-control-sm',
      onchange: async e => {
        const value = e.target.value;
        if (PROTOCOL_VERSIONS.includes(value)) {
          device.version = value;
        } else {
          delete device.version;
        }
        if (!(await persist())) { renderAll(); }
      },
    }, [
      el('option', { value: '' }, 'Auto'),
      ...PROTOCOL_VERSIONS.map(v => el('option', { value: v }, v)),
    ]);
    versionSelect.value = PROTOCOL_VERSIONS.includes(device.version) ? device.version : '';

    const keyInput = el('input', {
      class: 'form-control form-control-sm',
      type: 'password',
      placeholder: 'Paste local key',
      'aria-label': `Local key for ${device.name}`,
      oninput: e => draftKeys.set(device.id, e.target.value),
    });
    keyInput.value = draftKeys.get(device.id) || '';

    const saveKeyBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm btn-primary',
      onclick: async () => {
        const value = keyInput.value.trim();
        if (value.length !== 16) {
          homebridge.toast.error('Local keys are exactly 16 characters', device.name);
          return;
        }
        const previous = device.key;
        device.key = value;
        if (await persist(`Key saved for ${device.name}`)) {
          keyInput.value = '';
          draftKeys.delete(device.id);
          replacing.delete(device.id);
        } else {
          device.key = previous;
        }
        renderAll();
      },
    }, 'Save');

    const fetchKeyBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm btn-link p-0',
      title: 'Fetch this fan’s local key from Tuya Cloud using the credentials below',
      onclick: () => fetchKeysFor([device.id]),
    }, 'Fetch from cloud');

    const removeBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm btn-link link-secondary p-0',
      onclick: async () => {
        if (!confirmFn(`Remove ${device.name} from the config?`)) { return; }
        platform.devices = platform.devices.filter(d => d.id !== device.id);
        await persist(`Removed ${device.name}`);
        renderAll();
      },
    }, 'Remove');

    const keySection = device.key && !replacing.has(device.id)
      ? el('div', { class: 'fan-key' }, [
        el('span', { class: 'small text-success' }, '✓ Key set'),
        el('button', {
          type: 'button',
          class: 'btn btn-sm btn-link link-secondary p-0',
          onclick: () => { replacing.add(device.id); renderAll(); },
        }, 'Replace'),
      ])
      : el('div', { class: 'fan-key' }, [
        el('span', { class: 'small text-warning-emphasis' }, replacing.has(device.id) ? 'New key' : 'Key needed'),
        keyInput, saveKeyBtn, fetchKeyBtn,
        replacing.has(device.id)
          ? el('button', {
            type: 'button',
            class: 'btn btn-sm btn-link link-secondary p-0',
            onclick: () => { replacing.delete(device.id); renderAll(); },
          }, 'Cancel')
          : null,
      ]);

    const idPill = el('span', { class: 'fan-id', title: device.id }, `…${device.id.slice(-6)}`);

    return el('div', { class: 'fan-row' }, [
      el('div', { class: 'fan-head' }, [
        nameInput,
        idPill,
        badgeFor(device),
        el('div', { class: 'spacer' }),
        removeBtn,
      ]),
      el('div', { class: 'fan-meta' }, [
        keySection,
        toggle(device, 'hasLight', 'Light'),
        toggle(device, 'exposeModeSwitches', 'Expose mode switches'),
      ]),
      el('details', { class: 'fan-adv' }, [
        el('summary', {}, 'Advanced'),
        el('div', { class: 'fan-adv-body' }, [
          el('div', { class: 'fan-adv-field' }, [
            el('label', { class: 'small text-muted mb-0', for: ipInputId }, 'Pinned IP'),
            ipInput,
            el('span', { class: 'small text-muted' }, 'Leave blank to discover automatically'),
            ipError,
          ]),
          el('div', { class: 'fan-adv-field' }, [
            el('label', { class: 'small text-muted mb-0', for: versionInputId }, 'Protocol version'),
            versionSelect,
            el('span', { class: 'small text-muted' }, 'Auto uses the version announced during discovery (usually 3.3)'),
          ]),
        ]),
      ]),
    ]);
  }

  function discoveredOnlyRow(id, info) {
    const addBtn = el('button', {
      type: 'button',
      class: 'btn btn-sm btn-outline-primary',
      onclick: async () => {
        const entry = {
          id,
          name: `Fan ${id.slice(-4)}`,
          key: '',
          hasLight: false,
          exposeModeSwitches: false,
        };
        if (isValidIpv4(info.ip)) {
          entry.ip = info.ip;
        }
        if (PROTOCOL_VERSIONS.includes(info.version)) {
          entry.version = info.version;
        }
        platform.devices.push(entry);
        await persist(`Added fan ${id.slice(-4)}`);
        renderAll();
      },
    }, 'Add to config');

    return el('div', { class: 'fan-row' }, [
      el('div', { class: 'fan-head' }, [
        el('span', { class: 'fan-id', title: id }, `…${id.slice(-6)}`),
        el('span', { class: 'small text-muted' }, `${info.ip} · v${info.version}`),
        el('span', { class: 'badge bg-secondary' }, 'Not configured'),
        el('div', { class: 'spacer' }),
        addBtn,
      ]),
    ]);
  }

  function renderAll() {
    const list = document.getElementById('fan-list');
    if (!list) { return; }
    list.textContent = '';

    const configuredIds = new Set(platform.devices.map(d => d.id));
    const discoveredOnly = [...discovered.entries()].filter(([id]) => !configuredIds.has(id));

    if (platform.devices.length === 0 && discoveredOnly.length === 0) {
      list.appendChild(
        el('div', { class: 'fan-empty' }, 'No fans configured yet — click "Scan for fans" below to find them on your network.'),
      );
      return;
    }

    for (const [index, device] of platform.devices.entries()) {
      list.appendChild(configuredRow(device, index));
    }
    for (const [id, info] of discoveredOnly) {
      list.appendChild(discoveredOnlyRow(id, info));
    }
  }

  // ---- actions -----------------------------------------------------------
  async function scan() {
    if (isBusy()) { return; }
    setBusy(true);
    homebridge.showSpinner();
    const status = document.getElementById('scan-status');
    if (status) {
      status.textContent = 'Scanning, this takes about 30 seconds...';
    }
    try {
      const response = await homebridge.request('/discover');
      const found = Array.isArray(response) ? response : [];
      // Merge, never replace — a fan missed by this scan stays known from a
      // previous one, and a configured fan missed here is never dropped.
      // A zero-result scan does not record itself at all so an earlier scan's
      // genuine warning is never cleared.
      if (found.length > 0) {
        lastScanIds = new Set(found.map(d => d.id));
      }
      for (const d of found) {
        discovered.set(d.id, { ip: d.ip, version: d.version });
      }
      if (status) {
        status.textContent = found.length === 0
          ? 'Found 0 fans. Nothing is online, or broadcasts are not reaching Homebridge — fan status left unchanged.'
          : `Found ${found.length} fan(s) on the network.`;
      }
      homebridge.toast.success(`Scan complete: ${found.length} fan(s) found`);
      renderAll();
    } catch (e) {
      if (status) {
        status.textContent = 'Scan failed.';
      }
      homebridge.toast.error(e?.message || 'Scan failed', 'Discovery');
    } finally {
      homebridge.hideSpinner();
      setBusy(false);
    }
  }

  async function fetchKeysFor(ids) {
    if (isBusy()) { return; }
    const clientId = document.getElementById('clientId').value.trim();
    const secretEl = document.getElementById('secret');
    const secret = secretEl.value.trim();
    const region = document.getElementById('region').value;
    if (!clientId || !secret) {
      homebridge.toast.warning('Enter your Tuya Access ID and Secret first', 'Cloud fetch');
      return;
    }
    if (!ids.length) {
      homebridge.toast.warning('No fans to fetch keys for', 'Cloud fetch');
      return;
    }
    setBusy(true);
    homebridge.showSpinner();
    const status = document.getElementById('fetch-status');
    if (status) {
      status.textContent = 'Contacting Tuya...';
    }
    try {
      const response = await homebridge.request('/keys', { clientId, secret, region, ids });
      const devices = Array.isArray(response?.devices) ? response.devices : [];
      const failed = Array.isArray(response?.failed) ? response.failed : [];
      const byId = new Map(devices.map(d => [d.id, d]));
      let updated = 0;
      for (const device of platform.devices) {
        const fetched = byId.get(device.id);
        if (fetched) {
          device.key = fetched.key;
          updated += 1;
        }
      }
      let saved = true;
      if (updated > 0) {
        saved = await persist();
      }
      if (!saved) {
        if (status) {
          status.textContent = 'Could not save the fetched key(s).';
        }
      } else if (failed.length > 0) {
        const names = failed.map(f => {
          const known = platform.devices.find(d => d.id === f.id);
          return `${known ? known.name : f.id}: ${f.message}`;
        }).join('; ');
        if (status) {
          status.textContent = `Updated ${updated} key(s); ${failed.length} failed.`;
        }
        homebridge.toast.warning(names, 'Some fans could not be fetched');
      } else {
        if (status) {
          status.textContent = `Updated ${updated} key(s).`;
        }
        homebridge.toast.success(`Updated ${updated} key(s) from Tuya Cloud`);
      }
      renderAll();
    } catch (e) {
      if (status) {
        status.textContent = '';
      }
      homebridge.toast.error(e?.message || 'Could not fetch keys', 'Cloud fetch');
    } finally {
      // Never leave the secret sitting in the DOM longer than needed for this call.
      secretEl.value = '';
      homebridge.hideSpinner();
      setBusy(false);
    }
  }

  async function loadConfig() {
    const config = await homebridge.getPluginConfig();
    platform = config[0] ?? platform;
    platform.devices = platform.devices || [];
    renderAll();
  }

  function mount() {
    document.getElementById('scan')?.addEventListener('click', scan);
    document.getElementById('fetch-all')?.addEventListener('click', () => {
      fetchKeysFor(platform.devices.map(d => d.id));
    });
    homebridge.addEventListener('ready', loadConfig);
  }

  return {
    mount,
    loadConfig,
    renderAll,
    persist,
    setBusy,
    isBusy,
    badgeFor,
    scan,
    fetchKeysFor,
  };
}

// Auto-boot only inside the real Homebridge browser UI — importing this module in
// Node/Vitest has no `window.homebridge` and must have zero side effects.
if (typeof window !== 'undefined' && typeof document !== 'undefined' && window.homebridge) {
  const controller = createUiController(window.homebridge, document, {
    confirm: message => window.confirm(message),
  });
  controller.mount();
}
