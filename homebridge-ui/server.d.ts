/**
 * `server.js` is plain JS (it is loaded by the Homebridge UI host straight from the
 * installed package and imports from `dist/`, so it is not part of the TypeScript build).
 * These declarations exist so `test/server.test.ts` is type-checked against the real
 * exported signatures and return shapes rather than silently treated as `any`.
 */
export interface DiscoveredFan {
  id: string;
  ip: string;
  version: string;
}

export interface CloudFanKey {
  id: string;
  name: string;
  key: string;
  ip: string;
  online: boolean;
}

export interface FailedKeyFetch {
  id: string;
  message: string;
}

export interface KeysResponse<T = CloudFanKey> {
  devices: T[];
  failed: FailedKeyFetch[];
}

export interface CloudClientLike<T = CloudFanKey> {
  authenticate(): Promise<void>;
  getDevice(id: string): Promise<T>;
}

export interface CloudConstructorLike<T = CloudFanKey> {
  new (clientId: string, secret: string, region: string): CloudClientLike<T>;
}

export interface UiServerLike {
  onRequest(path: string, handler: (payload?: unknown) => Promise<unknown> | unknown): void;
}

export interface RouteDependencies<T = CloudFanKey> {
  discover?: (timeoutMs?: number) => Promise<DiscoveredFan[]>;
  TuyaCloud?: CloudConstructorLike<T>;
}

export const DISCOVER_TIMEOUT_MS: number;

export function validateKeysRequest(body: unknown): void;

export function handleKeysRequest<T = CloudFanKey>(
  body: unknown,
  deps?: Pick<RouteDependencies<T>, 'TuyaCloud'>,
): Promise<KeysResponse<T>>;

export function fetchKeys<T>(
  cloud: { getDevice(id: string): Promise<T> },
  ids: string[],
): Promise<KeysResponse<T>>;

export function registerRoutes<T = CloudFanKey>(
  server: UiServerLike,
  deps?: RouteDependencies<T>,
): void;
