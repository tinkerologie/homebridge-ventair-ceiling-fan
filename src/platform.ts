import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  MatterAccessory,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { CeilingFanAccessory } from './accessory.js';
import { parsePlatformConfig, type VentairDevice } from './config.js';
import { percentToStep } from './dps.js';
import { sanitizeLogLabel } from './log.js';
import { MatterFanBridge, matterUuid } from './matter.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { FanStateManager } from './state.js';
import type { DiscoveredDevice } from './tuya/discovery.js';
import { discover } from './tuya/discovery.js';
import { TuyapiDevice } from './tuya/tuyapi.js';

export class HomebridgeVentairCeilingFan implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  public readonly matterAccessories: Map<string, MatterAccessory> = new Map();
  private readonly devices: VentairDevice[];
  /** IDs from the RAW config — see `removeStaleAccessories`. */
  private readonly configuredIds: string[];
  private readonly stateManagers: FanStateManager[] = [];
  private readonly hapAccessories: CeilingFanAccessory[] = [];
  private readonly matterBridges: MatterFanBridge[] = [];

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    const { devices, configuredIds } = parsePlatformConfig(config as { devices?: unknown }, log);
    this.devices = devices;
    this.configuredIds = configuredIds;

    this.log.debug('Finished initializing platform:', this.config.name);

    this.api.on('didFinishLaunching', () => {
      // Rejections here would otherwise be an unhandled promise on the bridge.
      this.discoverDevices().catch(error => {
        this.log.error('Device setup failed:', error instanceof Error ? error.message : error);
      });
    });

    // Release every fan's single LAN session immediately on bridge shutdown/restart
    // instead of leaving sockets open until TCP keepalive times out.
    this.api.on('shutdown', () => {
      this.shutdown();
    });
  }

  private shutdown(): void {
    for (const accessory of this.hapAccessories) {
      try {
        accessory.detach();
      } catch (error) {
        this.log.debug('HAP accessory detach failed during shutdown:', error instanceof Error ? error.message : error);
      }
    }
    this.hapAccessories.length = 0;

    for (const bridge of this.matterBridges) {
      try {
        bridge.detach();
      } catch (error) {
        this.log.debug('Matter bridge detach failed during shutdown:', error instanceof Error ? error.message : error);
      }
    }
    this.matterBridges.length = 0;

    for (const manager of this.stateManagers) {
      try {
        manager.stop();
      } catch (error) {
        this.log.debug('Fan state manager stop failed during shutdown:', error instanceof Error ? error.message : error);
      }
    }
    this.stateManagers.length = 0;
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loading accessory from cache:', sanitizeLogLabel(accessory.displayName));
    this.accessories.set(accessory.UUID, accessory);
  }

  configureMatterAccessory(accessory: MatterAccessory): void {
    this.log.info('Loading Matter accessory from cache:', sanitizeLogLabel(accessory.displayName));
    this.matterAccessories.set(accessory.UUID, accessory);
  }

  private isHapBridgedEnabled(): boolean {
    return this.api.isHapEnabled?.() !== false && !this.api.isHapExternalsOnly?.();
  }

  private isMatterBridgedEnabled(): boolean {
    return Boolean(this.api.isMatterEnabled?.() && !this.api.isMatterExternalsOnly?.() && this.api.matter);
  }

  async discoverDevices(): Promise<void> {
    const hapActive = this.isHapBridgedEnabled();
    const matterActive = this.isMatterBridgedEnabled();

    if (!hapActive && !matterActive) {
      this.log.warn(
        'Both HAP and Matter bridged accessories are disabled on this bridge; skipping fan setup and Tuya LAN connections.',
      );
      return;
    }

    // No discovery/connection attempt when nothing is configured, but stale cleanup
    // below must still run — otherwise clearing `devices` leaves dead tiles in HomeKit
    // forever.
    if (this.devices.length > 0) {
      // A discovery failure must not abort setup for devices with a static `ip` — same
      // per-device containment policy as parsePlatformConfig() and the setupDevice() try/catch below.
      let addresses: Map<string, DiscoveredDevice>;
      try {
        addresses = await this.resolveAddresses();
      } catch (error) {
        this.log.warn('Device discovery failed:', error instanceof Error ? error.message : error);
        addresses = new Map();
      }

      for (const device of this.devices) {
        const uuid = this.api.hap.uuid.generate(device.id);
        // One bad fan must cost one fan, not the bridge — same philosophy as parsePlatformConfig.
        // uuid is still recorded below even on failure, so a transient setup error doesn't
        // also make removeStaleAccessories() delete the accessory from the Home app.
        try {
          await this.setupDevice(device, uuid, addresses, hapActive, matterActive);
        } catch (error) {
          this.log.error(
            `Setup failed for "${sanitizeLogLabel(device.name)}":`,
            error instanceof Error ? error.message : error,
          );
        }
      }
    }

    if (hapActive) {
      this.removeStaleAccessories();
    }
    if (matterActive) {
      await this.removeStaleMatterAccessories();
    }
  }

  private async setupDevice(
    device: VentairDevice,
    uuid: string,
    addresses: Map<string, DiscoveredDevice>,
    hapActive: boolean,
    matterActive: boolean,
  ): Promise<void> {
    const found = addresses.get(device.id);
    const ip = device.ip ?? found?.ip;
    // An explicitly configured version is the user's override and always wins. Otherwise
    // use what the device announced over UDP — a 3.4/3.5 fan constructed as 3.3 never
    // connects, which silently defeated the automatic discovery this plugin advertises.
    const version = device.version ?? found?.version ?? '3.3';

    const safeName = sanitizeLogLabel(device.name);

    if (!ip) {
      // Not fatal: tuyapi's own find() retries in the background.
      this.log.warn(`Could not discover an address for "${safeName}"; it will keep retrying.`);
    }

    const transport = new TuyapiDevice({ id: device.id, key: device.key, version, ip, label: device.name }, this.log);
    const stateManager = new FanStateManager(device, transport, this.log);

    let hapReady = false;
    let matterReady = false;
    let hapAccessory: CeilingFanAccessory | undefined;

    if (hapActive) {
      try {
        const existing = this.accessories.get(uuid);
        if (existing) {
          this.log.info('Restoring accessory from cache:', sanitizeLogLabel(existing.displayName));
          existing.context.device = device;
          hapAccessory = new CeilingFanAccessory(this, existing, device, stateManager);
        } else {
          this.log.info('Adding new ceiling fan:', safeName);
          const accessory = new this.api.platformAccessory(device.name, uuid, this.api.hap.Categories.FAN);
          accessory.context.device = device;
          hapAccessory = new CeilingFanAccessory(this, accessory, device, stateManager);
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
          this.accessories.set(uuid, accessory);
        }
        this.hapAccessories.push(hapAccessory);
        hapReady = true;
      } catch (error) {
        hapAccessory?.detach();
        if (!matterActive) {
          stateManager.stop();
          throw error;
        }
        this.log.error(`HAP setup failed for "${safeName}":`, error instanceof Error ? error.message : error);
      }
    }

    if (matterActive) {
      try {
        if (!hapReady) {
          this.seedRememberedSpeedFromMatterCache(device.id, stateManager);
        }
        await this.registerMatter(device, stateManager);
        matterReady = true;
      } catch (error) {
        this.log.error(`Matter setup failed for "${safeName}":`, error instanceof Error ? error.message : error);
      }
    }

    if (!hapReady && !matterReady) {
      stateManager.stop();
      return;
    }

    stateManager.start();
    this.stateManagers.push(stateManager);
  }

  /**
   * When HAP is disabled (Matter-only bridge), seed Remembered Speed from the restored
   * cached Matter fanControl percentage setting instead of introducing extra disk state.
   */
  private seedRememberedSpeedFromMatterCache(deviceId: string, stateManager: FanStateManager): void {
    const cached = this.matterAccessories.get(matterUuid(deviceId));
    const percentSetting = cached?.clusters?.fanControl?.percentSetting;
    if (typeof percentSetting === 'number' && Number.isFinite(percentSetting) && percentSetting > 0) {
      stateManager.seedSpeedStep(percentToStep(percentSetting));
    }
  }

  /**
   * Register the Matter representation of a fan when Matter is enabled on the bridge.
   * Both `isMatterBridgedEnabled()` and optional chaining guard `api.matter` access.
   *
   * Always (re)registers even when `configureMatterAccessory` already restored this UUID
   * from disk cache: cached Matter accessories carry no command `handlers` functions, so
   * `AccessoryManager.registerAccessory()` attaches the live handlers to the restored
   * endpoint in place while preserving cached cluster state.
   */
  private async registerMatter(device: VentairDevice, stateManager: FanStateManager): Promise<void> {
    if (!this.isMatterBridgedEnabled() || !this.api.matter) {
      return;
    }

    const bridge = new MatterFanBridge(this.api.matter, device, stateManager, this.log);
    const accessory = bridge.buildAccessory();

    this.log.info('Registering Matter fan:', sanitizeLogLabel(device.name));
    await this.api.matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.matterAccessories.set(bridge.uuid, accessory);
    bridge.attach();
    this.matterBridges.push(bridge);
  }

  /** Only run discovery if at least one device is missing an explicit address. */
  private async resolveAddresses(): Promise<Map<string, DiscoveredDevice>> {
    if (this.devices.every(d => d.ip)) {
      return new Map();
    }
    this.log.debug('Scanning for Tuya devices on the local network...');
    const found = await discover();
    this.log.debug(`Discovery found ${found.length} device(s).`);
    // The whole record, not just the address: the announced protocol version is the
    // other half of what a device needs to connect. See `setupDevice`.
    return new Map(found.map(d => [d.id, d]));
  }

  /**
   * Find and evict cached accessories whose UUID is no longer backed by any raw
   * configured device ID.
   *
   * Keyed off the RAW configured IDs, never the parsed ones: `parsePlatformConfig` drops
   * an entry that fails validation, so keying off `devices` would unregister a Fan over a
   * mistyped key, discarding its room, scenes and automations irreversibly. Shared by both
   * HAP and Matter stale-accessory cleanup so neither transport can drift from this rule.
   */
  private extractStaleAccessories<T extends { UUID: string; displayName: string }>(
    cache: Map<string, T>,
    toUuid: (deviceId: string) => string,
    label: string,
  ): T[] {
    const desired = new Set(this.configuredIds.map(toUuid));
    const stale: T[] = [];

    for (const [uuid, accessory] of cache) {
      if (!desired.has(uuid)) {
        this.log.info(`Removing ${label} no longer in config:`, sanitizeLogLabel(accessory.displayName));
        cache.delete(uuid);
        stale.push(accessory);
      }
    }

    return stale;
  }

  private removeStaleAccessories(): void {
    const stale = this.extractStaleAccessories(this.accessories, id => this.api.hap.uuid.generate(id), 'accessory');
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  private async removeStaleMatterAccessories(): Promise<void> {
    if (!this.isMatterBridgedEnabled() || !this.api.matter) {
      return;
    }
    const stale = this.extractStaleAccessories(this.matterAccessories, matterUuid, 'Matter accessory');
    if (stale.length === 0) {
      return;
    }
    try {
      await this.api.matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    } catch (error) {
      this.log.warn('Removing stale Matter accessories failed:', error instanceof Error ? error.message : error);
    }
  }
}
