export type SiteScriptEffect = 'read' | 'write';

export type SiteScriptRoute = {
  id: string;
  origin: string;
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  effect: SiteScriptEffect;
};

export type SiteScriptStep =
  | { kind: 'request' | 'navigate'; route: string; next: number }
  | { kind: 'extract'; field: string; next: number }
  | { kind: 'fill'; field: string; param: string; next: number }
  | { kind: 'assert'; check: string; next: number }
  | { kind: 'branch'; check: string; yes: number; no: number }
  | { kind: 'next'; cursor: string }
  | { kind: 'submit'; route: string }
  | { kind: 'done' }
  | { kind: 'halt'; reason: 'login' | 'otp' | 'captcha' | 'drift' | 'unsupported' };

export type SiteScript = {
  version: 1;
  operation: string;
  access: SiteScriptEffect;
  capability: string;
  routes: SiteScriptRoute[];
  steps: SiteScriptStep[];
};

export type SiteScriptIssue = 'FORMAT' | 'LIMIT' | 'SHAPE' | 'ROUTE' | 'GRAPH' | 'EFFECT';

export type DeepReadonly<T> = {
  readonly [K in keyof T]: DeepReadonly<T[K]>;
};

export type ParsedSiteScript = { ok: true; script: DeepReadonly<SiteScript> } | { ok: false; code: SiteScriptIssue; path: string };
