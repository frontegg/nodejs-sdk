export const E2E_BASE_URL = process.env.FRONTEGG_BASE_URL || '';
export const E2E_CLIENT_ID = process.env.FRONTEGG_CLIENT_ID || '';
export const E2E_API_KEY = process.env.FRONTEGG_API_KEY || '';

export function requireApiKey(): void {
  if (!hasApiKey()) {
    throw new Error('FRONTEGG_CLIENT_ID and FRONTEGG_API_KEY are required for e2e tests');
  }
}

export function hasApiKey(): boolean {
  return !!E2E_CLIENT_ID && !!E2E_API_KEY;
}
