import axios, { AxiosError, AxiosResponse } from 'axios';
import { config } from '../config';
import Logger from '../components/logger';
import { retry } from '../utils';

const REFRESH_RETRY_DELAY_MS = 60 * 1000;

export class FronteggAuthenticator {
  public accessToken: string = '';
  // When the token should be refreshed, which is before it stops being valid
  private accessTokenExpiry = Date.now();
  private accessTokenValidUntil = 0;
  private clientId: string = '';
  private apiKey: string = '';
  private refreshTimeout: NodeJS.Timeout | null = null;
  private shuttingDown: boolean = false;

  public async init(clientId: string, apiKey: string) {
    this.clientId = clientId;
    this.apiKey = apiKey;
    let numberOfTries = 3;
    if (process.env.FRONTEGG_AUTHENTICATOR_NUMBER_OF_TRIES) {
      if (isNaN(+process.env.FRONTEGG_AUTHENTICATOR_NUMBER_OF_TRIES)) {
        Logger.error('got invalid value for FRONTEGG_AUTHENTICATOR_NUMBER_OF_TRIES');
      } else {
        numberOfTries = +process.env.FRONTEGG_AUTHENTICATOR_NUMBER_OF_TRIES;
      }
    }

    return retry(() => this.authenticate(), {
      numberOfTries,
      secondsDelayRange: {
        min: 0.5,
        max: 5,
      },
    });
  }

  public async refreshAuthentication() {
    await this.authenticate(true);
  }

  public async validateAuthentication() {
    if (this.accessToken === '' || this.accessTokenExpiry === 0 || Date.now() >= this.accessTokenExpiry) {
      Logger.info('authentication token needs refresh - going to refresh it');
      await this.refreshAuthentication();
    }
  }

  public async shutdown() {
    this.shuttingDown = true;
    if (this.refreshTimeout !== null) {
      clearTimeout(this.refreshTimeout);
    }
  }

  private scheduleRefresh(delayMs: number) {
    if (this.refreshTimeout !== null) {
      clearTimeout(this.refreshTimeout);
      this.refreshTimeout = null;
    }
    if (this.shuttingDown) {
      return;
    }

    this.refreshTimeout = setTimeout(() => {
      // Nothing awaits this call, so a rejection here would be unhandled and terminate the process
      this.refreshAuthentication().catch(() => {
        Logger.error(`Failed to refresh the authentication token, trying again in ${REFRESH_RETRY_DELAY_MS / 1000}s`);
        this.scheduleRefresh(REFRESH_RETRY_DELAY_MS);
      });
    }, delayMs);
  }

  private async authenticate(force = false) {
    if (this.accessToken !== '' && !force) {
      return;
    }
    Logger.info('posting authentication request');

    let response: AxiosResponse<any>;
    try {
      response = await axios.post(config.urls.authenticationService, {
        clientId: this.clientId,
        secret: this.apiKey,
      });
    } catch (e) {
      Logger.error('Failed to authenticate with Frontegg');

      if (e instanceof AxiosError) {
        const axiosError = <AxiosError>e;
        Logger.error(`Failed with status - ${axiosError.response?.status}`);
      }

      this.accessTokenExpiry = 0;
      if (Date.now() >= this.accessTokenValidUntil) {
        this.accessToken = '';
      }
      throw new Error('Failed to authenticate with Frontegg');
    }

    Logger.info('authenticated with frontegg');

    // Get the token and the expiration time
    const { token, expiresIn } = response.data;
    // Save the token
    this.accessToken = token;
    // Next refresh is when we have only 20% of the sliding window remaining
    const nextRefresh = expiresIn * 1000 * 0.8;
    this.accessTokenExpiry = Date.now() + nextRefresh;
    this.accessTokenValidUntil = Date.now() + expiresIn * 1000;

    this.scheduleRefresh(nextRefresh);
  }
}
