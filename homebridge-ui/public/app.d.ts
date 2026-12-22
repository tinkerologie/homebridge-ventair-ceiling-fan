/**
 * `app.js` is plain zero-build browser ESM loaded directly by `index.html`.
 * These declarations exist so `test/ui-persist.test.ts` is type-checked against the
 * real exported controller contract.
 */
export const PROTOCOL_VERSIONS: readonly ['3.1', '3.2', '3.3', '3.4', '3.5'];

export function isValidIpv4(value: unknown): boolean;

export interface DeviceConfig {
  id: string;
  name: string;
  key: string;
  ip?: string;
  version?: string;
  hasLight?: boolean;
  exposeModeSwitches?: boolean;
}

export interface PlatformConfig {
  platform: string;
  name: string;
  devices?: DeviceConfig[];
  [key: string]: unknown;
}

export interface HomebridgeUiHost {
  getPluginConfig(): Promise<PlatformConfig[]>;
  updatePluginConfig(config: PlatformConfig[]): Promise<void>;
  savePluginConfig(): Promise<void>;
  request(path: string, body?: unknown): Promise<unknown>;
  showSpinner(): void;
  hideSpinner(): void;
  addEventListener(event: string, listener: () => unknown): void;
  toast: {
    success(message: string, title?: string): void;
    error(message: string, title?: string): void;
    warning(message: string, title?: string): void;
  };
}

export interface UiElementLike {
  className: string;
  textContent: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  classList?: {
    add(...tokens: string[]): void;
    remove(...tokens: string[]): void;
    contains(token: string): boolean;
  };
  setAttribute(name: string, value: string): void;
  getAttribute?(name: string): string | null;
  removeAttribute?(name: string): void;
  appendChild(child: unknown): void;
  addEventListener(type: string, handler: (event: { target: UiElementLike }) => unknown): void;
}

export interface UiDocumentLike {
  createElement(tag: string): UiElementLike;
  createTextNode(text: string): unknown;
  getElementById(id: string): UiElementLike | null;
  querySelectorAll(selector: string): UiElementLike[];
}

export interface UiControllerOptions {
  confirm?: (message: string) => boolean;
}

export interface UiController {
  mount(): void;
  loadConfig(): Promise<void>;
  renderAll(): void;
  persist(message?: string): Promise<boolean>;
  setBusy(value: boolean): void;
  isBusy(): boolean;
  badgeFor(device: Pick<DeviceConfig, 'id'>): UiElementLike;
  scan(): Promise<void>;
  fetchKeysFor(ids: string[]): Promise<void>;
}

export function createUiController(
  homebridge: HomebridgeUiHost,
  document: UiDocumentLike,
  options?: UiControllerOptions,
): UiController;
