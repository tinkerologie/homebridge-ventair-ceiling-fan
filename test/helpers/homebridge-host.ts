import { createHash } from 'node:crypto';
import type {
  API,
  Characteristic,
  CharacteristicValue,
  HAP,
  Logging,
  MatterAccessory,
  MatterAPI,
  MatterHandlerContext,
  PlatformAccessory,
  Service,
} from 'homebridge';
import { vi, type Mock } from 'vitest';

/** Standard HAP UUIDs for the services and characteristics used by this plugin. */
const SERVICE_UUIDS = {
  AccessoryInformation: '0000003E-0000-1000-8000-0026BB765291',
  Fanv2: '000000B7-0000-1000-8000-0026BB765291',
  Lightbulb: '00000043-0000-1000-8000-0026BB765291',
  Switch: '00000049-0000-1000-8000-0026BB765291',
} as const;

const CHARACTERISTIC_UUIDS = {
  Manufacturer: '00000020-0000-1000-8000-0026BB765291',
  Model: '00000021-0000-1000-8000-0026BB765291',
  Name: '00000023-0000-1000-8000-0026BB765291',
  ConfiguredName: '000000E3-0000-1000-8000-0026BB765291',
  SerialNumber: '00000030-0000-1000-8000-0026BB765291',
  FirmwareRevision: '00000052-0000-1000-8000-0026BB765291',
  Active: '000000B0-0000-1000-8000-0026BB765291',
  RotationSpeed: '00000029-0000-1000-8000-0026BB765291',
  RotationDirection: '00000028-0000-1000-8000-0026BB765291',
  On: '00000025-0000-1000-8000-0026BB765291',
  Brightness: '00000008-0000-1000-8000-0026BB765291',
} as const;

function resolveUuid(typeOrUuid: unknown): string {
  if (typeof typeOrUuid === 'string') {
    return typeOrUuid;
  }
  if (typeOrUuid && (typeof typeOrUuid === 'object' || typeof typeOrUuid === 'function') && 'UUID' in typeOrUuid) {
    return String((typeOrUuid as { UUID: string }).UUID);
  }
  return String(typeOrUuid);
}

function deterministicUuid(input: string): string {
  const hash = createHash('sha1').update(`hap:${input}`).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

export interface TestLogger extends Logging {
  info: Mock;
  success: Mock;
  warn: Mock;
  error: Mock;
  debug: Mock;
  log: Mock;
}

export function createTestLogger(prefix = 'test'): TestLogger {
  const fn = vi.fn();
  return Object.assign(fn, {
    prefix,
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    log: vi.fn(),
  }) as unknown as TestLogger;
}

export class FakeHapStatusError extends Error {
  constructor(public readonly hapStatus: number) {
    super(`HAPStatus ${hapStatus}`);
    this.name = 'HapStatusError';
  }
}

export class FakeHapCharacteristic {
  value: CharacteristicValue | null = null;
  props: Record<string, unknown> = {};
  onSetHandler?: (value: CharacteristicValue) => Promise<void> | void;
  onGetHandler?: () => Promise<CharacteristicValue> | CharacteristicValue;

  constructor(public readonly UUID: string) {}

  onSet(fn: (value: CharacteristicValue) => Promise<void> | void): this {
    this.onSetHandler = fn;
    return this;
  }

  onGet(fn: () => Promise<CharacteristicValue> | CharacteristicValue): this {
    this.onGetHandler = fn;
    return this;
  }

  setProps(props: Record<string, unknown>): this {
    Object.assign(this.props, props);
    return this;
  }

  updateValue(value: CharacteristicValue): this {
    this.value = value;
    return this;
  }

  async triggerSet(value: CharacteristicValue): Promise<void> {
    if (!this.onSetHandler) {
      throw new Error(`No onSet handler registered for characteristic ${this.UUID}`);
    }
    await this.onSetHandler(value);
  }

  triggerGet(): Promise<CharacteristicValue> | CharacteristicValue {
    if (!this.onGetHandler) {
      throw new Error(`No onGet handler registered for characteristic ${this.UUID}`);
    }
    return this.onGetHandler();
  }
}

export class FakeHapService {
  readonly characteristics = new Map<string, FakeHapCharacteristic>();
  readonly setCharacteristicCalls: Array<{ uuid: string; value: CharacteristicValue }> = [];
  readonly updateCharacteristic: Mock<(type: unknown, value: CharacteristicValue) => FakeHapService>;

  constructor(
    public readonly displayName: string,
    public readonly UUID: string,
    public readonly subtype?: string,
  ) {
    this.updateCharacteristic = vi.fn((type: unknown, value: CharacteristicValue) => {
      const char = this.getCharacteristic(type);
      char.value = value;
      return this;
    });
  }

  testCharacteristic(type: unknown): boolean {
    return this.characteristics.has(resolveUuid(type));
  }

  getCharacteristic(type: unknown): FakeHapCharacteristic {
    const uuid = resolveUuid(type);
    let char = this.characteristics.get(uuid);
    if (!char) {
      char = new FakeHapCharacteristic(uuid);
      this.characteristics.set(uuid, char);
    }
    return char;
  }

  setCharacteristic(type: unknown, value: CharacteristicValue): this {
    const uuid = resolveUuid(type);
    const char = this.getCharacteristic(uuid);
    char.value = value;
    this.setCharacteristicCalls.push({ uuid, value });
    return this;
  }
}

function makeServiceCtor(name: string, uuid: string) {
  return Object.assign(
    class FakeServiceCtor {
      static readonly UUID = uuid;
    },
    { serviceName: name },
  );
}

function makeCharacteristicCtor<E extends Record<string, number> = Record<string, never>>(
  uuid: string,
  enums?: E,
) {
  return Object.assign(
    class FakeCharacteristicCtor {
      static readonly UUID = uuid;
    },
    enums ?? ({} as E),
  );
}

function createFakeHap(): HAP {
  const ServiceMap = {
    AccessoryInformation: makeServiceCtor('AccessoryInformation', SERVICE_UUIDS.AccessoryInformation),
    Fanv2: makeServiceCtor('Fanv2', SERVICE_UUIDS.Fanv2),
    Lightbulb: makeServiceCtor('Lightbulb', SERVICE_UUIDS.Lightbulb),
    Switch: makeServiceCtor('Switch', SERVICE_UUIDS.Switch),
  };

  const CharacteristicMap = {
    Manufacturer: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.Manufacturer),
    Model: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.Model),
    Name: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.Name),
    ConfiguredName: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.ConfiguredName),
    SerialNumber: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.SerialNumber),
    FirmwareRevision: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.FirmwareRevision),
    Active: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.Active, { ACTIVE: 1, INACTIVE: 0 }),
    RotationSpeed: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.RotationSpeed),
    RotationDirection: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.RotationDirection, {
      CLOCKWISE: 0,
      COUNTER_CLOCKWISE: 1,
    }),
    On: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.On),
    Brightness: makeCharacteristicCtor(CHARACTERISTIC_UUIDS.Brightness),
  };

  return {
    Service: ServiceMap,
    Characteristic: CharacteristicMap,
    Categories: { FAN: 3 },
    HAPStatus: {
      SUCCESS: 0,
      SERVICE_COMMUNICATION_FAILURE: -70402,
      RESOURCE_BUSY: -70403,
      READ_ONLY_CHARACTERISTIC: -70404,
      WRITE_ONLY_CHARACTERISTIC: -70405,
      NOTIFICATION_NOT_SUPPORTED: -70406,
      OUT_OF_RESOURCE: -70407,
      OPERATION_TIMED_OUT: -70408,
      RESOURCE_DOES_NOT_EXIST: -70409,
      INVALID_VALUE_IN_REQUEST: -70410,
      INSUFFICIENT_AUTHORIZATION: -70411,
      NOT_ALLOWED_IN_CURRENT_STATE: -70412,
    },
    HapStatusError: FakeHapStatusError,
    uuid: {
      generate: deterministicUuid,
    },
  } as unknown as HAP;
}

export class FakeMatterProtocolError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly clusterCode?: number,
  ) {
    super(message);
    this.name = 'MatterProtocolError';
  }
}

class FakeMatterBusyError extends FakeMatterProtocolError {
  constructor(message = 'Device is busy') {
    super(message, 156);
    this.name = 'Busy';
  }
}

class FakeMatterTimeoutError extends FakeMatterProtocolError {
  constructor(message = 'Operation timed out') {
    super(message, 148);
    this.name = 'Timeout';
  }
}

class FakeMatterConstraintError extends FakeMatterProtocolError {
  constructor(message = 'Value out of range or invalid') {
    super(message, 135);
    this.name = 'ConstraintError';
  }
}

class FakeMatterInvalidActionError extends FakeMatterProtocolError {
  constructor(message = 'Invalid action or values') {
    super(message, 128);
    this.name = 'InvalidAction';
  }
}

class FakeMatterInvalidInStateError extends FakeMatterProtocolError {
  constructor(message = 'Operation not allowed in current state') {
    super(message, 203);
    this.name = 'InvalidInState';
  }
}

class FakeMatterFailureError extends FakeMatterProtocolError {
  constructor(message = 'Operation failed') {
    super(message, 1);
    this.name = 'Failure';
  }
}

class FakeMatterResourceExhaustedError extends FakeMatterProtocolError {
  constructor(message = 'Insufficient resources') {
    super(message, 137);
    this.name = 'ResourceExhausted';
  }
}

class FakeMatterPermissionDeniedError extends FakeMatterProtocolError {
  constructor(message = 'Permission denied') {
    super(message, 126);
    this.name = 'PermissionDenied';
  }
}

class FakeMatterNotFoundError extends FakeMatterProtocolError {
  constructor(message = 'Entity not found') {
    super(message, 139);
    this.name = 'NotFound';
  }
}

export const fakeMatterStatus = {
  MatterProtocolError: FakeMatterProtocolError,
  Busy: FakeMatterBusyError,
  Timeout: FakeMatterTimeoutError,
  ConstraintError: FakeMatterConstraintError,
  InvalidAction: FakeMatterInvalidActionError,
  InvalidInState: FakeMatterInvalidInStateError,
  Failure: FakeMatterFailureError,
  ResourceExhausted: FakeMatterResourceExhaustedError,
  PermissionDenied: FakeMatterPermissionDeniedError,
  NotFound: FakeMatterNotFoundError,
  isMatterProtocolError: (error: unknown): error is FakeMatterProtocolError => error instanceof FakeMatterProtocolError,
};

export interface FakeMatterApi extends MatterAPI {
  registerPlatformAccessories: Mock<MatterAPI['registerPlatformAccessories']>;
  updatePlatformAccessories: Mock<MatterAPI['updatePlatformAccessories']>;
  unregisterPlatformAccessories: Mock<MatterAPI['unregisterPlatformAccessories']>;
  updateAccessoryState: Mock<(uuid: string, cluster: string, attributes: Record<string, unknown>, partId?: string) => Promise<void>>;
  getAccessoryState: Mock<(uuid: string, cluster: string, partId?: string) => Promise<Record<string, unknown> | undefined>>;
}

export function createMatterHandlerContext(
  uuid = '00000000-0000-0000-0000-000000000000',
  partId?: string,
): MatterHandlerContext {
  return partId === undefined ? { uuid } : { uuid, partId };
}

export function createFakeMatterApi(
  registeredAccessories: Map<string, MatterAccessory> = new Map(),
  overrides: Partial<Record<keyof MatterAPI, unknown>> = {},
): FakeMatterApi {
  const clusterStates = new Map<string, Record<string, unknown>>();
  const stateKey = (uuid: string, cluster: string, partId?: string) => `${uuid}:${partId ?? ''}:${cluster}`;

  const types = {
    FanControl: {
      FanMode: { Off: 0, Low: 1, Medium: 2, High: 3, On: 4, Auto: 5, Smart: 6 },
      FanModeSequence: {
        OffLowMedHigh: 0,
        OffLowHigh: 1,
        OffLowMedHighAuto: 2,
        OffLowHighAuto: 3,
        OffHighAuto: 4,
        OffHigh: 5,
      },
    },
  };

  const registerPlatformAccessories = vi.fn(
    async (_pluginId: string, _platformName: string, accessories: MatterAccessory[]) => {
      for (const acc of accessories) {
        registeredAccessories.set(acc.UUID, acc);
        if (acc.clusters) {
          for (const [cluster, attrs] of Object.entries(acc.clusters)) {
            if (attrs && typeof attrs === 'object') {
              clusterStates.set(stateKey(acc.UUID, cluster), { ...(attrs as Record<string, unknown>) });
            }
          }
        }
        for (const part of acc.parts ?? []) {
          if (part.clusters) {
            for (const [cluster, attrs] of Object.entries(part.clusters)) {
              if (attrs && typeof attrs === 'object') {
                clusterStates.set(stateKey(acc.UUID, cluster, part.id), { ...(attrs as Record<string, unknown>) });
              }
            }
          }
        }
      }
    },
  );

  const updatePlatformAccessories = vi.fn(async (accessories: MatterAccessory[]) => {
    for (const acc of accessories) {
      if (registeredAccessories.has(acc.UUID)) {
        registeredAccessories.set(acc.UUID, acc);
      }
    }
  });

  const unregisterPlatformAccessories = vi.fn(
    async (_pluginId: string, _platformName: string, accessories: MatterAccessory[]) => {
      for (const acc of accessories) {
        registeredAccessories.delete(acc.UUID);
        for (const key of [...clusterStates.keys()]) {
          if (key.startsWith(`${acc.UUID}:`)) {
            clusterStates.delete(key);
          }
        }
      }
    },
  );

  const updateAccessoryState = vi.fn(
    async (uuid: string, cluster: string, attributes: Record<string, unknown>, partId?: string) => {
      const key = stateKey(uuid, cluster, partId);
      const prev = clusterStates.get(key) ?? {};
      clusterStates.set(key, { ...prev, ...attributes });
    },
  );

  const getAccessoryState = vi.fn(
    async (uuid: string, cluster: string, partId?: string) => {
      const state = clusterStates.get(stateKey(uuid, cluster, partId));
      return state ? { ...state } : undefined;
    },
  );

  const base = {
    uuid: { generate: deterministicUuid },
    deviceTypes: {
      Fan: { name: 'Fan', code: 0x002b },
      DimmableLight: { name: 'DimmableLight', code: 0x0101 },
      OnOffSwitch: { name: 'OnOffSwitch', code: 0x0103 },
      OnOffOutlet: { name: 'OnOffOutlet', code: 0x010a },
    },
    deviceRequirements: {},
    clusters: types,
    clusterNames: {
      OnOff: 'onOff',
      FanControl: 'fanControl',
      LevelControl: 'levelControl',
    },
    types,
    status: fakeMatterStatus,
    registerPlatformAccessories,
    updatePlatformAccessories,
    unregisterPlatformAccessories,
    updateAccessoryState,
    getAccessoryState,
    switch: {
      emit: vi.fn().mockResolvedValue(undefined),
    },
    ...overrides,
  };

  return base as unknown as FakeMatterApi;
}

class FakePlatformAccessoryImpl {
  context: Record<string, unknown> = {};
  readonly services: FakeHapService[] = [];
  readonly addService: Mock;
  readonly removeService: Mock;
  category: number;

  constructor(
    public displayName: string,
    public UUID: string,
    category = 3,
  ) {
    this.category = category;
    this.services.push(new FakeHapService('AccessoryInformation', SERVICE_UUIDS.AccessoryInformation));

    this.addService = vi.fn((typeOrService: unknown, name?: string, subtype?: string) => {
      if (typeOrService instanceof FakeHapService) {
        this.services.push(typeOrService);
        return typeOrService;
      }
      const uuid = resolveUuid(typeOrService);
      const serviceName =
        name
        ?? (typeof typeOrService === 'function' && 'serviceName' in typeOrService
          ? String((typeOrService as { serviceName: string }).serviceName)
          : uuid);
      const svc = new FakeHapService(serviceName, uuid, subtype);
      this.services.push(svc);
      return svc;
    });

    this.removeService = vi.fn((svc: FakeHapService) => {
      const idx = this.services.indexOf(svc);
      if (idx !== -1) {
        this.services.splice(idx, 1);
      }
    });
  }

  updateDisplayName(name: string): void {
    if (name) {
      this.displayName = name;
    }
  }

  getService(typeOrName: unknown): FakeHapService | undefined {
    const uuid = resolveUuid(typeOrName);
    return this.services.find(s => s.UUID === uuid || s.displayName === typeOrName);
  }

  getServiceById(typeOrUuid: unknown, subtype: string): FakeHapService | undefined {
    const uuid = resolveUuid(typeOrUuid);
    return this.services.find(s => s.UUID === uuid && s.subtype === subtype);
  }
}

export interface FakeAccessoryFixture {
  /** Typed as `PlatformAccessory` for zero-cast handoff to production code. */
  readonly accessory: PlatformAccessory;
  readonly UUID: string;
  readonly displayName: string;
  readonly context: Record<string, unknown>;
  readonly services: FakeHapService[];
  readonly addService: Mock;
  readonly removeService: Mock;
  getService(typeOrName: unknown): FakeHapService | undefined;
  getServiceById(typeOrUuid: unknown, subtype: string): FakeHapService | undefined;
  getCharacteristic(service: unknown, characteristic: unknown, subtype?: string): FakeHapCharacteristic | undefined;
}

function wrapAccessoryFixture(impl: FakePlatformAccessoryImpl): FakeAccessoryFixture {
  return {
    accessory: impl as unknown as PlatformAccessory,
    get UUID() {
      return impl.UUID;
    },
    get displayName() {
      return impl.displayName;
    },
    get context() {
      return impl.context;
    },
    get services() {
      return impl.services;
    },
    addService: impl.addService,
    removeService: impl.removeService,
    getService: (typeOrName: unknown) => impl.getService(typeOrName),
    getServiceById: (typeOrUuid: unknown, subtype: string) => impl.getServiceById(typeOrUuid, subtype),
    getCharacteristic: (service: unknown, characteristic: unknown, subtype?: string) => {
      const svc = subtype !== undefined ? impl.getServiceById(service, subtype) : impl.getService(service);
      return svc?.getCharacteristic(characteristic);
    },
  };
}

export interface HomebridgeHostOptions {
  /** Whether HAP is enabled on the bridge (default `true`). */
  hapEnabled?: boolean;
  /** Whether HAP is in externalsOnly mode (default `false`). */
  hapExternalsOnly?: boolean;
  /** Whether Matter is enabled on the bridge (default `false`). */
  matterEnabled?: boolean;
  /** Whether Matter is in externalsOnly mode (default `false`). */
  matterExternalsOnly?: boolean;
  /**
   * Simulate Homebridge 2.0–2.4 where `isHapEnabled`, `isHapExternalsOnly`,
   * and `isMatterExternalsOnly` do not exist on `api`.
   */
  legacyPre25?: boolean;
  /**
   * Simulate Homebridge 1.8.x where Matter APIs and Homebridge 2.5+ flags
   * do not exist on `api`.
   */
  legacy1x?: boolean;
  /** Optional overrides merged onto `FakeMatterApi` when Matter is enabled. */
  matterOverrides?: Partial<Record<keyof MatterAPI, unknown>>;
}

export interface TestHomebridgeApi extends API {
  registerPlatform: Mock;
  registerPlatformAccessories: Mock<API['registerPlatformAccessories']>;
  updatePlatformAccessories: Mock<API['updatePlatformAccessories']>;
  unregisterPlatformAccessories: Mock<API['unregisterPlatformAccessories']>;
  readonly matter?: FakeMatterApi;
}

export interface TestHomebridgeHost {
  readonly api: TestHomebridgeApi;
  readonly log: TestLogger;
  readonly hap: HAP;
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  readonly matter?: FakeMatterApi;
  readonly matterContext: MatterHandlerContext;
  /** Narrow platform context assignable directly to `CeilingFanPlatform`. */
  readonly platform: {
    readonly Service: typeof Service;
    readonly Characteristic: typeof Characteristic;
    readonly log: TestLogger;
    readonly api: TestHomebridgeApi;
  };
  readonly registeredHapAccessories: Map<string, FakeAccessoryFixture>;
  readonly registeredMatterAccessories: Map<string, MatterAccessory>;
  createAccessory(displayName: string, uuid: string, category?: number): FakeAccessoryFixture;
  inspectAccessory(accessory: PlatformAccessory): FakeAccessoryFixture;
  emit(event: 'didFinishLaunching' | 'shutdown'): void;
}

/**
 * Shared, typed Homebridge 2.6 host test adapter.
 *
 * Covers HAP enablement, Matter enablement, externals-only flags, pre-2.5 / 1.x
 * compatibility modes, HAP service/characteristic tracking, and Matter 2.6
 * registration, state updates, and protocol status errors without loading
 * `matter.js` at test runtime.
 */
export function createHomebridgeHost(options: HomebridgeHostOptions = {}): TestHomebridgeHost {
  const hapEnabled = options.hapEnabled ?? true;
  const hapExternalsOnly = options.hapExternalsOnly ?? false;
  const matterEnabled = options.legacy1x ? false : (options.matterEnabled ?? false);
  const matterExternalsOnly = matterEnabled ? (options.matterExternalsOnly ?? false) : false;

  const log = createTestLogger();
  const hap = createFakeHap();
  const listeners: Record<'didFinishLaunching' | 'shutdown', Array<() => void>> = {
    didFinishLaunching: [],
    shutdown: [],
  };

  const registeredHapAccessories = new Map<string, FakeAccessoryFixture>();
  const registeredMatterAccessories = new Map<string, MatterAccessory>();
  const fixturesByAccessory = new WeakMap<object, FakeAccessoryFixture>();

  const matter = matterEnabled
    ? createFakeMatterApi(registeredMatterAccessories, options.matterOverrides)
    : undefined;

  function createAccessory(displayName: string, uuid: string, category?: number): FakeAccessoryFixture {
    const impl = new FakePlatformAccessoryImpl(displayName, uuid, category);
    const fixture = wrapAccessoryFixture(impl);
    fixturesByAccessory.set(impl, fixture);
    return fixture;
  }

  function inspectAccessory(accessory: PlatformAccessory): FakeAccessoryFixture {
    const existing = fixturesByAccessory.get(accessory as unknown as object);
    if (existing) {
      return existing;
    }
    if (accessory instanceof FakePlatformAccessoryImpl) {
      const fixture = wrapAccessoryFixture(accessory);
      fixturesByAccessory.set(accessory, fixture);
      return fixture;
    }
    throw new Error(`Accessory ${accessory.UUID} was not created by this Homebridge host`);
  }

  class BoundPlatformAccessory extends FakePlatformAccessoryImpl {
    constructor(displayName: string, uuid: string, category?: number) {
      super(displayName, uuid, category);
      fixturesByAccessory.set(this, wrapAccessoryFixture(this));
    }
  }

  const registerPlatform = vi.fn();
  const registerPlatformAccessories = vi.fn(
    (_pluginId: string, _platformName: string, accessories: PlatformAccessory[]) => {
      for (const acc of accessories) {
        registeredHapAccessories.set(acc.UUID, inspectAccessory(acc));
      }
    },
  );
  const updatePlatformAccessories = vi.fn<API['updatePlatformAccessories']>();
  const unregisterPlatformAccessories = vi.fn(
    (_pluginId: string, _platformName: string, accessories: PlatformAccessory[]) => {
      for (const acc of accessories) {
        registeredHapAccessories.delete(acc.UUID);
      }
    },
  );

  const apiRecord: Record<string, unknown> = {
    version: 2.7,
    serverVersion: options.legacy1x ? '1.8.4' : options.legacyPre25 ? '2.4.0' : '2.6.0',
    hap,
    platformAccessory: BoundPlatformAccessory,
    registerPlatform,
    registerPlatformAccessories,
    updatePlatformAccessories,
    unregisterPlatformAccessories,
    publishExternalAccessories: vi.fn(),
    versionGreaterOrEqual: vi.fn().mockReturnValue(!options.legacy1x),
    on(event: 'didFinishLaunching' | 'shutdown', fn: () => void) {
      listeners[event].push(fn);
      return apiRecord;
    },
    once(event: 'didFinishLaunching' | 'shutdown', fn: () => void) {
      const wrapped = () => {
        const idx = listeners[event].indexOf(wrapped);
        if (idx !== -1) {
          listeners[event].splice(idx, 1);
        }
        fn();
      };
      listeners[event].push(wrapped);
      return apiRecord;
    },
    off(event: 'didFinishLaunching' | 'shutdown', fn: () => void) {
      const idx = listeners[event].indexOf(fn);
      if (idx !== -1) {
        listeners[event].splice(idx, 1);
      }
      return apiRecord;
    },
    removeListener(event: 'didFinishLaunching' | 'shutdown', fn: () => void) {
      const idx = listeners[event].indexOf(fn);
      if (idx !== -1) {
        listeners[event].splice(idx, 1);
      }
      return apiRecord;
    },
  };

  if (!options.legacy1x) {
    apiRecord.isMatterAvailable = vi.fn().mockReturnValue(true);
    apiRecord.isMatterEnabled = vi.fn().mockReturnValue(matterEnabled);
    if (matter) {
      apiRecord.matter = matter;
    }
  }

  if (!options.legacy1x && !options.legacyPre25) {
    apiRecord.isHapEnabled = vi.fn().mockReturnValue(hapEnabled);
    apiRecord.isHapExternalsOnly = vi.fn().mockReturnValue(hapExternalsOnly);
    apiRecord.isMatterExternalsOnly = vi.fn().mockReturnValue(matterExternalsOnly);
  }

  const api = apiRecord as unknown as TestHomebridgeApi;

  return {
    api,
    log,
    hap,
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    matter,
    matterContext: createMatterHandlerContext(),
    platform: {
      Service: hap.Service,
      Characteristic: hap.Characteristic,
      log,
      api,
    },
    registeredHapAccessories,
    registeredMatterAccessories,
    createAccessory,
    inspectAccessory,
    emit(event: 'didFinishLaunching' | 'shutdown') {
      for (const fn of [...listeners[event]]) {
        fn();
      }
    },
  };
}
