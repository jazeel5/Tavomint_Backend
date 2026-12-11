import test from 'node:test';
import assert from 'node:assert/strict';
import {
  companyContext,
  schemaFor,
  withCompany,
} from '../src/modules/companies/company-context.js';

test('Company context rejects missing, malformed and fallback schema identifiers', () => {
  for (const value of [
    undefined,
    {},
    { schemaName: '' },
    { schemaName: 'public,other' },
    { schemaName: 'company_invalid' },
  ])
    assert.throws(() => withCompany(value, () => {}), /Invalid company schema/);
  assert.equal(schemaFor({ schemaName: 'public' }), 'public');
});
test('Concurrent company continuations retain their own scope and restore the caller', async () => {
  const a = { schemaName: 'company_' + 'a'.repeat(32) },
    b = { schemaName: 'company_' + 'b'.repeat(32) };
  const scopes = await Promise.all(
    [a, b].map((company) =>
      withCompany(company, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return companyContext.getStore();
      })
    )
  );
  assert.deepEqual(scopes, [a, b]);
  assert.equal(companyContext.getStore(), undefined);
});
