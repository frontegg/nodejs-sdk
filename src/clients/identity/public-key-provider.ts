import { createPublicKey } from 'crypto';
import Logger from '../../components/logger';

const REFRESH_COOLDOWN_MS = 30 * 1000;
const INITIAL_FAILURE_DELAY_MS = 1000;
const MAX_FAILURE_DELAY_MS = 30 * 1000;

export class PublicKeyProvider {
  private publicKey = '';
  private nextFetchAt = 0;
  private consecutiveFailures = 0;
  private pendingFetch: Promise<void> | null = null;

  constructor(private readonly fetchPublicKey: (isRefresh: boolean) => Promise<string>) {}

  public async get(): Promise<string> {
    if (!this.publicKey) {
      await this.fetchOnce();
    }

    return this.publicKey;
  }

  /** Returns the last good key when a new one cannot be fetched or is not due yet. */
  public async refresh(rejectedKey: string): Promise<string> {
    if (this.publicKey !== rejectedKey || !this.canFetch()) {
      return this.publicKey;
    }

    try {
      await this.fetchOnce();
    } catch (e) {
      return this.publicKey;
    }

    return this.publicKey;
  }

  private canFetch(): boolean {
    return this.pendingFetch !== null || Date.now() >= this.nextFetchAt;
  }

  private async fetchOnce(): Promise<void> {
    if (!this.canFetch()) {
      throw new Error('Public key is unavailable, waiting before the next fetch');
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
      const publicKey = await this.fetchPublicKey(Boolean(this.publicKey));
      if (!publicKey) {
        throw new Error('Public key is missing from the response');
      }
      createPublicKey(publicKey);

      this.publicKey = publicKey;
      this.consecutiveFailures = 0;
      this.nextFetchAt = Date.now() + REFRESH_COOLDOWN_MS;
    } catch (e) {
      Logger.warn('failed to fetch public key - ', e);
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
