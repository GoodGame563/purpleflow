import type { AdapterMethod } from './adapters.js';

export interface AdapterSecretInput {
  projectPath: string;
  connectionId: string;
  expectedEpoch: number;
  name: string;
  methods: AdapterMethod[];
}
export interface AdapterSecretView {
  connectionId: string;
  epoch: number;
  bindings: { name: string; hasValue: boolean; methods: AdapterMethod[]; allowedMethods: AdapterMethod[] }[];
}
/** This bridge never returns a value or a reference ID to the renderer. */
export interface AdapterSecretOwnerApi {
  list(projectPath: string, connectionId: string): Promise<AdapterSecretView>;
  save(input: AdapterSecretInput, value: string): Promise<AdapterSecretView>;
  revoke(input: AdapterSecretInput): Promise<AdapterSecretView>;
}

/** Main/utility-only identity, excluded from CoreApi and renderer events. */
export interface AdapterSecretScope {
  profileId: string;
  projectId: string;
  connectionId: string;
  revision: string;
  accountId: string;
  destination: string;
  name: string;
  methods: AdapterMethod[];
  referenceId: string;
  generation: number;
}
export interface AdapterSecretPreparation {
  scope: Omit<AdapterSecretScope, 'referenceId'>;
  previousReferenceId?: string;
}
export interface AdapterSecretResolve {
  method: AdapterMethod;
  scopes: AdapterSecretScope[];
}
export interface AdapterSecretPort {
  profileId: string;
  resolve(request: AdapterSecretResolve): Promise<Record<string, string>>;
}
export type AdapterSecretOwnerCommand =
  | { action: 'list'; projectPath: string; connectionId: string }
  | { action: 'prepare'; input: AdapterSecretInput }
  | { action: 'publish'; input: AdapterSecretInput; scope: AdapterSecretScope }
  | { action: 'revoke'; input: AdapterSecretInput };
