/** Public, JSON-only contract for locally installed program adapters. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type AdapterRuntime = 'node' | 'python' | 'native';
export type AdapterMethod = 'preflight' | 'execute' | 'status';
export type AdapterAccess = 'read' | 'write';
export type AdapterEventKind = 'sent' | 'accepted' | 'started';

/** Modes are intersected across all applicable project, connection and operation scopes. */
export type AdapterMode = 'forbidden' | 'ask' | 'automatic';
export type AdapterSource = 'owner' | 'agent' | 'stage' | 'schedule';
export type AdapterOperationState =
  'queued' | 'ask' | 'blocked' | 'denied' | 'dispatching' | 'pending' | 'unknown' | 'absent' | 'succeeded' | 'rejected' | 'failed';

export interface AdapterConnectionRight {
  connectionId: string;
  revision: string;
  destination: string;
  operation: string;
  capability: string;
  mode: AdapterMode;
  /** Omitted allows any schema-valid input in scope; [] denies every input. */
  allowedInputs?: Json[];
}

export interface AdapterSecretReference {
  referenceId: string;
  destination: string;
  methods: AdapterMethod[];
  generation: number;
}

/** Durable, secret-free connection revision and rights snapshot stored as one profile record. */
export interface AdapterConnectionRecord {
  version: 1;
  connectionId: string;
  project: string;
  packageId: string;
  revision: string;
  digest: string;
  manifestHash: string;
  runtimeHash: string;
  gitSha: string;
  destination: string;
  accountId: string;
  config: Json;
  configHash: string;
  operationsHash: string;
  /** CAS writer generation; changes for every atomic file update. */
  epoch: number;
  /** Rights changes use policyEpoch; repair sequence changes remain internal to the mandate. */
  policyEpoch: number;
  trustEpoch: number;
  trusted: boolean;
  revoked: boolean;
  rights: AdapterConnectionRight[];
  secretRefs: Record<string, AdapterSecretReference>;
  /** Private RepairTrust chain shares this same atomic connection file. */
  repair?: Json;
}

/** Trusted host-built identity. It is never accepted from adapter JSON. */
export interface AdapterContext {
  project: string;
  source: AdapterSource;
  principalId: string;
  runId?: string;
  stageId?: string;
  executionId?: string;
  attempt?: number;
}

/** A user-visible binding for one operation invocation. */
export interface AdapterBinding {
  connectionId: string;
  revision: string;
  operation: string;
  input: Json;
}

export interface AdapterCall extends AdapterBinding {
  intent: string;
}

/** Explicit safe projection of the durable operation journal. */
export interface AdapterOperationRow {
  key: string;
  seq: number;
  state: AdapterOperationState;
  call: AdapterCall;
  context: AdapterContext;
  code?: string;
  externalId?: string;
  url?: string;
  output?: Json;
  facts?: AdapterFacts;
  artifactIds: string[];
  /** Observed adapter notices, not authority to execute or proof of a final result. */
  events?: Array<{ id: string; kind: AdapterEventKind; at: string; externalId?: string }>;
}

/** Trusted host port; callers must not construct Context from request JSON. */
export interface AdapterOperations {
  submit(ctx: AdapterContext, call: AdapterCall): Promise<AdapterOperationRow>;
  get(ctx: AdapterContext, key: string): Promise<AdapterOperationRow>;
  decide(ctx: AdapterContext, key: string, seq: number, approve: boolean): Promise<AdapterOperationRow>;
  reconcile(ctx: AdapterContext, key: string): Promise<AdapterOperationRow>;
  retry(ctx: AdapterContext, key: string, seq: number): Promise<AdapterOperationRow>;
  stop(ctx: AdapterContext, key: string): Promise<AdapterOperationRow>;
}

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
