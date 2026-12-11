import { AsyncLocalStorage } from 'node:async_hooks';
export const companyContext = new AsyncLocalStorage();
export function schemaFor(company) {
  const schema = company?.schemaName;
  if (
    typeof schema !== 'string' ||
    !/^(public|company_[0-9a-f]{32})$/.test(schema)
  )
    throw new Error('Invalid company schema.');
  return schema;
}
export function withCompany(company, work) {
  schemaFor(company);
  return companyContext.run(company, work);
}
export async function installCompanyTokenTriggers(db) {
  for (const table of ['guest_links', 'print_agents'])
    await db.query(
      `CREATE TRIGGER company_token_registry AFTER INSERT OR UPDATE OF token_hash OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION tavomint_control.register_public_token()`
    );
  await db.query(
    'CREATE TRIGGER company_guest_registry_reset AFTER TRUNCATE ON guest_links FOR EACH STATEMENT EXECUTE FUNCTION tavomint_control.register_public_token()'
  );
}
