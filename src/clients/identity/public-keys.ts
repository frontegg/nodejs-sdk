import { createPublicKey, JsonWebKey } from 'crypto';
import { decode } from 'jsonwebtoken';
import Logger from '../../components/logger';

export interface IPublicKey {
  kid?: string;
  pem: string;
}

type JsonWebKeyWithId = JsonWebKey & { kid?: string; use?: string };

export interface IJsonWebKeySet {
  keys: JsonWebKeyWithId[];
}

/** Malformed keys are skipped, so that they do not block the valid ones. */
export const parseKeySet = (keySet: IJsonWebKeySet): IPublicKey[] => {
  const publicKeys = keySet.keys.filter(({ kty, use }) => kty === 'RSA' && use !== 'enc').flatMap(parseKey);
  if (!publicKeys.length) {
    throw new Error('The response has no usable public keys');
  }

  return publicKeys;
};

const parseKey = (key: JsonWebKeyWithId): IPublicKey[] => {
  try {
    const publicKey = createPublicKey({ key, format: 'jwk' });
    return [{ kid: key.kid, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }];
  } catch (e) {
    Logger.warn(`skipping a malformed public key - ${(e as Error).message}`);
    return [];
  }
};

/** Returns every key when none has the key id of the token. */
export const selectPublicKeys = (publicKeys: IPublicKey[], token: string): IPublicKey[] => {
  const tokenKeyId = getKeyId(token);
  const matchingKeys = publicKeys.filter(({ kid }) => tokenKeyId && kid === tokenKeyId);

  return matchingKeys.length ? matchingKeys : publicKeys;
};

const getKeyId = (token: string): string | undefined => {
  try {
    return decode(token, { complete: true })?.header.kid;
  } catch (e) {
    return undefined;
  }
};
