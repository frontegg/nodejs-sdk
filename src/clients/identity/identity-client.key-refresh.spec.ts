import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { createPublicKey, generateKeyPairSync } from 'crypto';
import { sign } from 'jsonwebtoken';
import Logger from '../../components/logger';
import { FronteggContext } from '../../components/frontegg-context';
import { config } from '../../config';
import { IdentityClient } from './identity-client';
import { AuthHeaderType, tokenTypes } from './types';

const keySetUrl = `${config.urls.identityService}/resources/configurations/v1/.well-known/jwks.json`;

const createKeyPair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

const oldKeyPair = createKeyPair();
const newKeyPair = createKeyPair();
const unknownKeyPair = createKeyPair();

const createJwk = (publicKey: string, kid = 'vendor') => ({
  ...createPublicKey(publicKey).export({ format: 'jwk' }),
  alg: 'RS256',
  use: 'sig',
  kid,
});

const createToken = (privateKey: string, expiresIn = 3600, keyid: string | undefined = 'vendor') =>
  sign({ sub: 'user-id', type: tokenTypes.UserToken, roles: ['viewer'] }, privateKey, {
    algorithm: 'RS256',
    expiresIn,
    ...(keyid && { keyid }),
  });

describe('Identity client public key refresh', () => {
  let axiosMock: InstanceType<typeof MockAdapter>;
  let client: IdentityClient;

  const countKeyFetches = () => axiosMock.history.get.filter(({ url }) => url === keySetUrl).length;
  const serveKeys = (...keys: object[]) => axiosMock.onGet(keySetUrl).reply(200, { keys });
  const serveKey = (publicKey: string) => serveKeys(createJwk(publicKey));
  const validate = (token: string) => client.validateToken(token, undefined, AuthHeaderType.JWT);

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(1);
    axiosMock = new MockAdapter(axios);
    axiosMock.onPost(config.urls.authenticationService).reply(({ data }) => {
      const hasCredentials = Boolean(JSON.parse(data).clientId);
      return hasCredentials ? [200, { token: 'vendor-token', expiresIn: 3600 }] : [401];
    });
    serveKey(oldKeyPair.publicKey);
    client = new IdentityClient({ FRONTEGG_CLIENT_ID: 'client-id', FRONTEGG_API_KEY: 'api-key' });
  });

  afterEach(() => {
    axiosMock.restore();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const replaceSigningKey = async () => {
    await validate(createToken(oldKeyPair.privateKey));
    serveKey(newKeyPair.publicKey);
    jest.advanceTimersByTime(30_000);
  };

  it('should accept a token signed with a new key without a restart', async () => {
    await replaceSigningKey();

    await expect(validate(createToken(newKeyPair.privateKey))).resolves.toMatchObject({ sub: 'user-id' });
    await expect(client.getPublicKey()).resolves.toEqual(newKeyPair.publicKey);
    expect(countKeyFetches()).toEqual(2);
  });

  it('should refresh the key when validating with any resolver', async () => {
    await replaceSigningKey();

    await expect(client.validateIdentityOnToken(createToken(newKeyPair.privateKey))).resolves.toMatchObject({
      sub: 'user-id',
    });
  });

  it('should refresh the key when credentials are only given to the constructor', async () => {
    jest.spyOn(FronteggContext, 'getContext').mockReturnValue({ FRONTEGG_CLIENT_ID: '', FRONTEGG_API_KEY: '' });
    const { FRONTEGG_CLIENT_ID, FRONTEGG_API_KEY, ...otherVariables } = process.env;
    jest.replaceProperty(process, 'env', otherVariables);
    await replaceSigningKey();

    await expect(client.validateIdentityOnToken(createToken(newKeyPair.privateKey))).resolves.toMatchObject({
      sub: 'user-id',
    });
  });

  it('should try to log in once per refresh during a login outage', async () => {
    await replaceSigningKey();
    const loginsBeforeOutage = axiosMock.history.post.length;
    axiosMock.onPost(config.urls.authenticationService).reply(500);

    await expect(validate(createToken(newKeyPair.privateKey))).rejects.toMatchObject({ statusCode: 401 });
    expect(axiosMock.history.post.length).toEqual(loginsBeforeOutage + 1);
  });

  it('should retry the login while there is no key yet', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    axiosMock.onPost(config.urls.authenticationService).replyOnce(500);

    await expect(validate(createToken(oldKeyPair.privateKey))).resolves.toMatchObject({ sub: 'user-id' });
  });

  it('should log a failed refresh once for all waiting requests', async () => {
    await replaceSigningKey();
    axiosMock.onGet(keySetUrl).reply(500);
    const warn = jest.spyOn(Logger, 'warn');
    const newToken = createToken(newKeyPair.privateKey);

    await Promise.allSettled(Array.from({ length: 20 }, () => validate(newToken)));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('should not log the vendor token when the fetch fails', async () => {
    axiosMock.onGet(keySetUrl).reply(500);
    const warn = jest.spyOn(Logger, 'warn');
    const error = jest.spyOn(Logger, 'error');

    await expect(validate(createToken(oldKeyPair.privateKey))).rejects.toMatchObject({ statusCode: 401 });
    const loggedValues = JSON.stringify([warn.mock.calls, error.mock.calls]);
    expect(loggedValues).toContain('status code 500');
    expect(loggedValues).not.toContain('vendor-token');
  });

  it('should fetch once per cooldown for concurrent tokens with bad signatures', async () => {
    await validate(createToken(oldKeyPair.privateKey));
    const badToken = createToken(unknownKeyPair.privateKey);
    const sendBadTokens = () => Promise.allSettled(Array.from({ length: 100 }, () => validate(badToken)));

    await sendBadTokens();
    expect(countKeyFetches()).toEqual(1);

    jest.advanceTimersByTime(30_000);
    const results = await sendBadTokens();
    await sendBadTokens();

    expect(countKeyFetches()).toEqual(2);
    expect(results.every(({ status }) => status === 'rejected')).toBe(true);
  });

  it('should share the first fetch between concurrent requests', async () => {
    await Promise.all(Array.from({ length: 20 }, () => validate(createToken(oldKeyPair.privateKey))));

    expect(countKeyFetches()).toEqual(1);
  });

  it.each([
    { name: 'expired', token: () => createToken(oldKeyPair.privateKey, -10), options: undefined },
    { name: 'malformed', token: () => 'not-a-token', options: undefined },
    { name: 'missing a role', token: () => createToken(oldKeyPair.privateKey), options: { roles: ['admin'] } },
  ])('should not refresh the key when the token is $name', async ({ token, options }) => {
    await replaceSigningKey();

    await expect(client.validateToken(token(), options, AuthHeaderType.JWT)).rejects.toBeDefined();
    expect(countKeyFetches()).toEqual(1);
  });

  it.each([
    { name: '429', fail: () => axiosMock.onGet(keySetUrl).reply(429) },
    { name: '500', fail: () => axiosMock.onGet(keySetUrl).reply(500) },
    { name: 'a timeout', fail: () => axiosMock.onGet(keySetUrl).timeout() },
    { name: 'no key set', fail: () => axiosMock.onGet(keySetUrl).reply(200, {}) },
    { name: 'an empty key set', fail: () => serveKeys() },
    { name: 'a malformed key', fail: () => serveKeys({ kty: 'RSA', kid: 'vendor' }) },
  ])('should keep the last good key and back off when the refresh returns $name', async ({ fail }) => {
    await replaceSigningKey();
    fail();
    const newToken = createToken(newKeyPair.privateKey);

    await expect(validate(newToken)).rejects.toMatchObject({ statusCode: 401 });
    await expect(validate(newToken)).rejects.toMatchObject({ statusCode: 401 });
    await expect(validate(createToken(oldKeyPair.privateKey))).resolves.toMatchObject({ sub: 'user-id' });
    expect(countKeyFetches()).toEqual(2);

    serveKey(newKeyPair.publicKey);
    jest.advanceTimersByTime(1_000);
    await expect(validate(newToken)).resolves.toMatchObject({ sub: 'user-id' });
  });

  it.each([
    { name: 'the same key id', oldKid: 'vendor', newKid: 'vendor', tokenKid: 'vendor' },
    { name: 'different key ids', oldKid: 'old', newKid: 'vendor', tokenKid: 'vendor' },
    { name: 'key ids that do not match the token', oldKid: 'old', newKid: 'new', tokenKid: 'vendor' },
    { name: 'a token without a key id', oldKid: 'old', newKid: 'new', tokenKid: '' },
  ])('should accept any published key with $name', async ({ oldKid, newKid, tokenKid }) => {
    serveKeys(createJwk(oldKeyPair.publicKey, oldKid), createJwk(newKeyPair.publicKey, newKid));

    await expect(validate(createToken(newKeyPair.privateKey, 3600, tokenKid))).resolves.toMatchObject({
      sub: 'user-id',
    });
    expect(countKeyFetches()).toEqual(1);
  });

  it('should ignore keys that cannot verify RS256 signatures', async () => {
    serveKeys({ kty: 'AKP', alg: 'ML-DSA-65' }, { kty: 'RSA', use: 'enc' }, createJwk(oldKeyPair.publicKey));

    await expect(validate(createToken(oldKeyPair.privateKey))).resolves.toMatchObject({ sub: 'user-id' });
  });

  it('should use the valid keys when another published key is malformed', async () => {
    serveKeys({ kty: 'RSA', kid: 'vendor', use: 'sig' }, createJwk(oldKeyPair.publicKey));

    await expect(validate(createToken(oldKeyPair.privateKey))).resolves.toMatchObject({ sub: 'user-id' });
    await expect(client.getPublicKey()).resolves.toEqual(oldKeyPair.publicKey);
  });

  it('should stop accepting a removed key within the keys lifetime', async () => {
    const oldToken = createToken(oldKeyPair.privateKey);
    serveKeys(createJwk(oldKeyPair.publicKey), createJwk(newKeyPair.publicKey));
    await validate(oldToken);
    serveKey(newKeyPair.publicKey);

    jest.advanceTimersByTime(5 * 60_000 - 1);
    await validate(oldToken);
    expect(countKeyFetches()).toEqual(1);

    jest.advanceTimersByTime(1);
    await validate(oldToken);
    await expect(client['publicKeyProvider']['pendingFetch']).resolves.toBeUndefined();
    await expect(validate(oldToken)).rejects.toMatchObject({ statusCode: 401 });
    expect(countKeyFetches()).toEqual(2);
  });

  it('should keep expired keys when loading new ones fails', async () => {
    const token = createToken(oldKeyPair.privateKey);
    await validate(token);
    axiosMock.onGet(keySetUrl).reply(500);
    jest.advanceTimersByTime(5 * 60_000);

    await validate(token);
    await expect(client['publicKeyProvider']['pendingFetch']).rejects.toBeDefined();
    await expect(validate(token)).resolves.toMatchObject({ sub: 'user-id' });
  });

  it('should double the delay up to 30 seconds when the first fetch keeps failing', async () => {
    axiosMock.onGet(keySetUrl).reply(500);
    const token = createToken(oldKeyPair.privateKey);
    await expect(validate(token)).rejects.toMatchObject({ statusCode: 401 });

    let expectedFetches = 1;
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      jest.advanceTimersByTime(delay - 1);
      await expect(validate(token)).rejects.toMatchObject({ statusCode: 401 });
      expect(countKeyFetches()).toEqual(expectedFetches);

      jest.advanceTimersByTime(1);
      await expect(validate(token)).rejects.toMatchObject({ statusCode: 401 });
      expectedFetches++;
      expect(countKeyFetches()).toEqual(expectedFetches);
    }

    serveKey(oldKeyPair.publicKey);
    jest.advanceTimersByTime(30_000);
    await expect(validate(token)).resolves.toMatchObject({ sub: 'user-id' });
  });
});
