import type { DpValue } from '../dps.js';

export type DpsListener = (dps: Record<string, DpValue>) => void;

/**
 * Everything the plugin needs from a Tuya transport.
 *
 * The accessory depends only on this, never on tuyapi directly — tuyapi's author has
 * stopped active development, so the concrete implementation must stay swappable.
 */
export interface TuyaDevice {
  readonly connected: boolean;
  connect(): Promise<void>;
  disconnect(): void;
  set(dps: Record<string, DpValue>): Promise<void>;
  get(): Promise<Record<string, DpValue>>;
  /**
   * Returns a disposer that detaches this listener. Discovery only runs once today so
   * nothing currently calls it, but every accessory/bridge that subscribes in its
   * constructor must have a way to detach if it's ever replaced on the same transport —
   * without this, a re-run stacks listeners forever on the shared connection.
   */
  onDps(listener: DpsListener): () => void;
  onConnected(listener: () => void): void;
  onDisconnected(listener: () => void): void;
}
