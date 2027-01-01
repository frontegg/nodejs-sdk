import { createPublicKey, JsonWebKey } from 'crypto';
import { decode } from 'jsonwebtoken';

export interface IPublicKey {
  kid?: string;
  pem: string;
}

export interface IJsonWebKeySet {
  keys: (JsonWebKey & { kid?: string; use?: string })[];
}

export const parseKeySet = (keySet: IJsonWebKeySet): IPublicKey[] => {
  const signingKeys = keySet.keys.filter(({ kty, use }) => kty === 'RSA' && use !== 'enc');
  if (!signingKeys.length) {
    throw new Error('Public keys are missing from the response');
  }

  return signingKeys.map((key) => {
    const publicKey = createPublicKey({ key, format: 'jwk' });
    return { kid: key.kid, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  });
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
