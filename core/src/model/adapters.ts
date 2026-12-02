/** Public, JSON-only contract for locally installed program adapters. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type AdapterRuntime = 'node' | 'python' | 'native';
export type AdapterMethod = 'preflight' | 'execute' | 'status';
export type AdapterAccess = 'read' | 'write';
export type AdapterEventKind = 'sent' | 'accepted' | 'started';

export interface SchemaBase {
  title?: string;
  description?: string;
}
export type Scalar = string | number | boolean;
export type ValueSchema = SchemaBase &
  (
    | { type: 'object'; properties: Record<string, ValueSchema>; required: string[]; additionalProperties: false }
    | { type: 'array'; items: ValueSchema }
    | { type: 'string' | 'boolean' | 'integer' | 'number'; enum?: Scalar[] }
  );

export interface AdapterOperation {
  id: string;
  title: string;
  access: AdapterAccess;
  capability: string;
  input: ValueSchema;
  output: ValueSchema;
  secrets: { preflight: string[]; execute: string[]; status: string[] };
  timeoutMs: number;
  retry: { intervalMs: number; limit: number };
  status: boolean;
  events: AdapterEventKind[];
  idempotency: 'none' | 'key';
  cancelOperation: string | null;
  artifacts: string[];
}

export interface AdapterManifest {
  protocol: 1;
  id: string;
  version: string;
  title: string;
  runtime: AdapterRuntime;
  entry: string;
  files: string[];
  args: string[];
  dependencies: string[];
  secretNames: string[];
  config: ValueSchema;
  operations: AdapterOperation[];
}

export interface AdapterIssue {
  code: string;
  path: string;
}
export interface AdapterPreview {
  manifest: AdapterManifest;
  directory: string;
  dataDir: string;
  runtimePath: string | null;
  fileHashes: Array<{ path: string; sha256: string }>;
  runtimeHash: string | null;
  digest: string;
  installedPath?: string;
  workDirectory?: string;
}
export interface AdapterEnvelope {
  protocol: 1;
  method: AdapterMethod;
  key: string;
  operation: string;
}
export interface AdapterFacts {
  destination: string;
  capability: string;
  trade?: { account: string; instrument: string } & (
    { units: string; priceCeiling: string; currency: string; margin: boolean; short: boolean } | { orderId: string }
  );
}
export interface AdapterRequest extends AdapterEnvelope {
  connectionId: string;
  destination: string;
  config: Json;
  input: Json;
  externalId?: string;
  facts?: AdapterFacts;
  secrets: Record<string, string>;
}
export interface AdapterNotice {
  id: string;
  key: string;
  kind: AdapterEventKind;
  externalId?: string;
  url?: string;
}
export type AdapterReply = AdapterEnvelope & { externalId?: string; url?: string } & (
    | { state: 'ready'; checked: string[]; facts?: AdapterFacts }
    | { state: 'unavailable'; reason: 'dependency' | 'access' | 'unsupported' }
    | { state: 'succeeded'; output: Json; artifacts: Record<string, string> }
    | { state: 'pending' | 'rejected' | 'absent' | 'unknown' }
  );
export interface AdapterDiagnostic {
  code: string;
  message: string;
}
