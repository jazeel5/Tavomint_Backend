import { AsyncLocalStorage } from 'node:async_hooks';

// Transactions recheck the authenticated session after acquiring the reset lock.
// Requests that were waiting when a reset committed cannot recreate old data.
export const staffRequestContext = new AsyncLocalStorage();
export const resetLock = 'tavomint-business-data-reset';
