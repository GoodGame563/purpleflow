import type { AccountApi, AccountResult } from '../shared/ipc';

export const unavailable = async <T = null>(): Promise<AccountResult<T>> => ({
  ok: false,
  error: 'Эта функция недоступна в персональной сборке.',
});

/** Local compatibility for clients from earlier releases; never contacts a remote service. */
export const account: AccountApi = {
  login: unavailable,
  register: unavailable,
  restore: unavailable,
  logout: async () => {},
  profile: unavailable,
  keys: unavailable,
  createKey: unavailable,
  useKey: unavailable,
  autoKey: unavailable,
  overview: unavailable,
  usage: unavailable,
  initialBalance: unavailable,
  requestEmailCode: unavailable,
  confirmEmailCode: unavailable,
  claimInitialBalance: unavailable,
  trialModels: unavailable,
  mediaModels: unavailable,
  paidBalance: unavailable,
};
