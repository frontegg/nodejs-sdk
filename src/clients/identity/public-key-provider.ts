import Logger from '../../components/logger';
import { IJsonWebKeySet, IPublicKey, parseKeySet } from './public-keys';

const KEYS_LIFETIME_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const INITIAL_FAILURE_DELAY_MS = 1000;
const MAX_FAILURE_DELAY_MS = 30 * 1000;

export class PublicKeyProvider {
  private publicKeys: IPublicKey[] = [];
  private expiresAt = 0;
  private nextFetchAt = 0;
  private consecutiveFailures = 0;
  private pendingFetch: Promise<void> | null = null;

  constructor(private readonly fetchKeySet: (isRefresh: boolean) => Promise<IJsonWebKeySet>) {}

  /** Expired keys are returned while new ones are loaded in the background. */
  public async get(): Promise<IPublicKey[]> {
    if (!this.publicKeys.length) {
      await this.fetchOnce();
    } else if (Date.now() >= this.expiresAt) {
      this.fetchOnce().catch(() => undefined);
    }

    return this.publicKeys;
  }

  /** Returns the last good keys when new ones cannot be fetched or are not due yet. */
  public async refresh(rejectedKeys: IPublicKey[]): Promise<IPublicKey[]> {
    if (this.publicKeys !== rejectedKeys || !this.canFetch()) {
      return this.publicKeys;
    }

    try {
      await this.fetchOnce();
    } catch (e) {
      return this.publicKeys;
    }

    return this.publicKeys;
  }

  private canFetch(): boolean {
    return this.pendingFetch !== null || Date.now() >= this.nextFetchAt;
  }

  private async fetchOnce(): Promise<void> {
    if (!this.canFetch()) {
      throw new Error('Public keys are unavailable, waiting before the next fetch');
    }

    if (!this.pendingFetch) {
      this.pendingFetch = this.fetchAndStore().finally(() => {
        this.pendingFetch = null;
      });
    }

    await this.pendingFetch;
  }

  private async fetchAndStore(): Promise<void> {
    try {
      const keySet = await this.fetchKeySet(this.publicKeys.length > 0);
      this.publicKeys = parseKeySet(keySet);
      this.expiresAt = Date.now() + KEYS_LIFETIME_MS;
      this.consecutiveFailures = 0;
      this.nextFetchAt = Date.now() + REFRESH_COOLDOWN_MS;
    } catch (e) {
      Logger.warn(`failed to fetch public keys - ${(e as Error).message}`);
      this.nextFetchAt = Date.now() + this.getFailureDelay();
      this.consecutiveFailures++;
      throw e;
    }
  }

  private getFailureDelay(): number {
    const delay = Math.min(INITIAL_FAILURE_DELAY_MS * 2 ** this.consecutiveFailures, MAX_FAILURE_DELAY_MS);
    const jitterRatio = 0.5 + Math.random() * 0.5;

    return delay * jitterRatio;
  }
}
