import axios from 'axios';
import { FronteggAuthenticator } from '../../authenticator';
import { config } from '../../config';
import Logger from '../../components/logger';
import { FronteggContext } from '../../components/frontegg-context';
import {
  AuthHeaderType,
  ExtractCredentialsResult, IAccessToken,
  IEntityWithRoles,
  IValidateTokenOptions,
  TEntity,
} from './types';
import { accessTokenHeaderResolver, authorizationHeaderResolver, TokenResolver } from './token-resolvers';
import { FailedToAuthenticateException, InvalidSignatureException } from './exceptions';
import { PublicKeyProvider } from './public-key-provider';
import { IFronteggContext } from '../../components/frontegg-context/types';

const tokenResolvers = [authorizationHeaderResolver, accessTokenHeaderResolver];
const REQUEST_TIMEOUT_MS = 10 * 1000;

export class IdentityClient {
  public static getInstance() {
    if (!IdentityClient.instance) {
      IdentityClient.instance = new IdentityClient(FronteggContext.getContext());
    }

    return IdentityClient.instance;
  }

  private static instance: IdentityClient;
  private readonly publicKeyProvider: PublicKeyProvider;
  private readonly context: IFronteggContext;

  public constructor(context: IFronteggContext) {
    this.context = context;
    this.publicKeyProvider = new PublicKeyProvider((isRefresh) => this.fetchPublicKey(isRefresh));
  }

  public async getPublicKey() {
    return await this.publicKeyProvider.get();
  }

  public async validateToken(
    token: string,
    options?: IValidateTokenOptions,
    type: AuthHeaderType = AuthHeaderType.JWT,
  ): Promise<TEntity> {
    const { token: formattedToken, publicKey } = await this.extractTokenCredentials(token, type);

    const resolver = tokenResolvers.find((resolver) => resolver.shouldHandle(type)) as TokenResolver<TEntity>;
    if (!resolver) {
      Logger.error('Failed to find token resolver');
      throw new FailedToAuthenticateException();
    }

    return await this.validateWithKeyRefresh(publicKey, (key) => resolver.validateToken(formattedToken, key, options));
  }

  public async validateIdentityOnToken(token: string, options?: IValidateTokenOptions)
      : Promise<IEntityWithRoles | IAccessToken> {
    const { token: formattedToken, publicKey } = await this.extractTokenCredentials(token, AuthHeaderType.JWT);

    return await this.validateWithKeyRefresh(publicKey, (key) =>
      this.validateWithAnyResolver(formattedToken, key, options),
    );
  }

  private async validateWithAnyResolver(
    token: string,
    publicKey: string,
    options?: IValidateTokenOptions,
  ): Promise<IEntityWithRoles | IAccessToken> {
    for(let i = 0; i < tokenResolvers.length; i++){
      try{
        const res =  await tokenResolvers[i].validateToken(token, publicKey, options);
        return res
      }catch(e){
        if (e instanceof InvalidSignatureException || i === tokenResolvers.length - 1) {
          throw e;
        }
      }
    }
    throw new FailedToAuthenticateException();
  }

  private async validateWithKeyRefresh<T>(publicKey: string, validate: (key: string) => Promise<T>): Promise<T> {
    try {
      return await validate(publicKey);
    } catch (e) {
      if (!(e instanceof InvalidSignatureException)) {
        throw e;
      }

      const refreshedKey = await this.publicKeyProvider.refresh(publicKey);
      if (refreshedKey === publicKey) {
        throw e;
      }

      return await validate(refreshedKey);
    }
  }

  private async extractTokenCredentials(token: string, type: AuthHeaderType): Promise<ExtractCredentialsResult> {
    if (type === AuthHeaderType.JWT) {
      try {
        token = token.replace('Bearer ', '');
      } catch (e) {
        Logger.error('Failed to extract token - ', token);
        throw new FailedToAuthenticateException();
      }
    }

    let publicKey: string;
    try {
      publicKey = await this.getPublicKey();
    } catch (e) {
      Logger.error('failed to get public key - ', e);
      throw new FailedToAuthenticateException();
    }

    return { publicKey, token };
  }

  private async fetchPublicKey(isRefresh: boolean): Promise<string> {
    const authenticator = new FronteggAuthenticator({
      numberOfTries: isRefresh ? 1 : undefined,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    Logger.info('going to authenticate');
    const { FRONTEGG_CLIENT_ID, FRONTEGG_API_KEY } = this.context;
    try {
      await authenticator.init(
        FRONTEGG_CLIENT_ID || process.env.FRONTEGG_CLIENT_ID || '',
        FRONTEGG_API_KEY || process.env.FRONTEGG_API_KEY || '',
      );
      Logger.info('going to get identity service configuration');
      const response = await axios.get(`${config.urls.identityService}/resources/configurations/v1`, {
        headers: {
          'x-access-token': authenticator.accessToken,
        },
        timeout: REQUEST_TIMEOUT_MS,
      });

      Logger.info('got identity service configuration');
      return response.data.publicKey;
    } finally {
      await authenticator.shutdown();
    }
  }
}
