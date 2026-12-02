import { createHash } from 'node:crypto';
import { assert } from '../../shared/domain.js';
import { day } from './operations.schemas.js';
export function range(query) {
  const from = query.from ? day.parse(query.from) : null;
  const to = query.to ? day.parse(query.to) : null;
  assert(
    !from || !to || from <= to,
    400,
    'Start date must be before the end date.'
  );
  return { from, to };
}
export const hash = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
