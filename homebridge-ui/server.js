import process from 'node:process';
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import { DEVICE_ID_RE } from '../dist/config.js';
import { discover } from '../dist/tuya/discovery.js';
import { TUYA_REGIONS, TuyaCloud } from '../dist/tuya/cloud.js';

// A single broadcast interval can miss a fan; 28s gives multiple announcement
// cycles a chance without making the user wait too long for feedback.
export const DISCOVER_TIMEOUT_MS = 28_000;

/**
 * Validates the `/keys` request payload's shape BEFORE a `TuyaCloud` instance is ever
 * constructed (which starts signing/authenticating requests) — a malformed request must
 * never reach the network layer at all.
 * Throws `RequestError`; returns nothing on success.
 */
export function validateKeysRequest(body) {
  if (typeof body !== 'object' || body === null) {
    throw new RequestError('request body must be an object');
  }
  const { clientId, secret, ids, region } = body;
  if (typeof clientId !== 'string' || !clientId) {
    throw new RequestError('clientId must be a non-empty string');
  }
  if (typeof secret !== 'string' || !secret) {
    throw new RequestError('secret must be a non-empty string');
  }
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => typeof id === 'string' && DEVICE_ID_RE.test(id))) {
    throw new RequestError('ids must be a non-empty array of valid Tuya device IDs');
  }
  // The region picks the Tuya data centre the credentials are signed against, so it must
  // be one of the four the UI offers — never whatever string the client happened to send.
  // Absent means "unspecified" and defaults to 'eu' below; anything else is rejected
  // outright rather than silently falling back, because the wrong data centre surfaces as
  // a baffling "check your credentials" error.
  if (region !== undefined && !Object.hasOwn(TUYA_REGIONS, region)) {
    throw new RequestError(`region must be one of: ${Object.keys(TUYA_REGIONS).join(', ')}`);
  }
}

/**
 * The `/keys` handler body, extracted so validation runs on the RAW request payload and
 * cloud construction can be injected in tests without booting the IPC server.
 * Destructuring in the handler's parameter list used to throw a raw TypeError on a
 * null/non-object body — before `validateKeysRequest` could run — which is exactly the
 * case the validator exists for.
 */
export async function handleKeysRequest(body, deps = {}) {
  validateKeysRequest(body);
  const CloudClass = deps.TuyaCloud ?? TuyaCloud;
  let cloud;
  try {
    cloud = new CloudClass(body.clientId, body.secret, body.region ?? 'eu');
    await cloud.authenticate();
  } catch (error) {
    throw new RequestError('Could not fetch keys', { message: error?.message || 'Unknown error' });
  }
  return fetchKeys(cloud, body.ids);
}

/**
 * Fetches per-fan local keys from an authenticated cloud client.
 *
 * One bad fan (rate limit, removed from the account, transient network error)
 * must cost one fan, not the whole batch — same skip-bad-device policy as
 * parsePlatformConfig() and platform.ts's per-device setup. `error.message` here is always
 * TuyaCloud's own thrown message (Tuya's body.msg / a network-class description) —
 * never the raw error object — so the Access ID/Secret can never leak into it.
 */
export async function fetchKeys(cloud, ids) {
  const results = await Promise.allSettled(ids.map(id => cloud.getDevice(id)));
  const devices = [];
  const failed = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      devices.push(result.value);
    } else {
      // `||`, not `??`: an empty-string `.message` (e.g. `new Error()` with no message
      // set) is not nullish, so `??` let it straight through and rendered a blank error
      // in the UI. Anything falsy — missing, undefined, or empty — falls back here.
      failed.push({ id: ids[i], message: result.reason?.message || 'Unknown error' });
    }
  });
  return { devices, failed };
}

/**
 * Registers all custom UI routes on `server`. Exposed as a standalone seam so tests can
 * exercise `/discover` and `/keys` (including validation and `RequestError` wrapping)
 * directly without booting the IPC-bound `HomebridgePluginUiServer` (whose constructor
 * calls `process.exit(1)` outside a child process).
 */
export function registerRoutes(server, deps = {}) {
  const discoverFn = deps.discover ?? discover;
  const CloudClass = deps.TuyaCloud ?? TuyaCloud;

  server.onRequest('/discover', async () => {
    try {
      return await discoverFn(DISCOVER_TIMEOUT_MS);
    } catch (error) {
      throw new RequestError('Discovery failed', { message: error?.message || 'Unknown error' });
    }
  });

  // Credentials arrive per-request and are never stored anywhere.
  server.onRequest('/keys', body => handleKeysRequest(body, { TuyaCloud: CloudClass }));
}

class VentairUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    registerRoutes(this);
    this.ready();
  }
}

if (process.send) {
  new VentairUiServer();
}
