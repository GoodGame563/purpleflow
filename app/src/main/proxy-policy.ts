import { explicitProxyUrl } from '../../../core/src/retired-provider';

export interface StoredProxy {
  baseUrl: string;
  codexBaseUrl: string;
  apiKeyEnc: string;
  enabled: boolean;
}

const emptyProxy = (): StoredProxy => ({ baseUrl: '', codexBaseUrl: '', apiKeyEnc: '', enabled: false });

/** Read-time quarantine also covers pre-personal profiles whose empty URL implied a remote default. */
export function cleanStoredProxy(raw: Partial<StoredProxy> | undefined): StoredProxy {
  if (!raw) return emptyProxy();
  const baseUrl = explicitProxyUrl(raw.baseUrl);
  const codexBaseUrl = explicitProxyUrl(raw.codexBaseUrl);
  if ((!baseUrl && !codexBaseUrl) || (raw.baseUrl && !baseUrl) || (raw.codexBaseUrl && !codexBaseUrl)) return emptyProxy();
  return { baseUrl, codexBaseUrl, apiKeyEnc: typeof raw.apiKeyEnc === 'string' ? raw.apiKeyEnc : '', enabled: raw.enabled !== false };
}

/** Changing either destination requires a newly supplied key, so a persisted key cannot follow an endpoint edit. */
export function patchStoredProxy(
  previous: StoredProxy,
  patch: { baseUrl?: string; codexBaseUrl?: string; apiKey?: string; enabled?: boolean },
  encrypt: (key: string) => string,
): StoredProxy {
  const current = cleanStoredProxy(previous);
  const next = { ...current, ...patch, apiKeyEnc: current.apiKeyEnc };
  const changed =
    (patch.baseUrl !== undefined && patch.baseUrl.trim() !== current.baseUrl) ||
    (patch.codexBaseUrl !== undefined && patch.codexBaseUrl.trim() !== current.codexBaseUrl);
  if (changed) next.apiKeyEnc = '';
  if (patch.apiKey !== undefined) next.apiKeyEnc = patch.apiKey.startsWith('ppk_') ? '' : encrypt(patch.apiKey);
  // Do not persist the plaintext patch key.
  return cleanStoredProxy({ baseUrl: next.baseUrl, codexBaseUrl: next.codexBaseUrl, apiKeyEnc: next.apiKeyEnc, enabled: next.enabled });
}
