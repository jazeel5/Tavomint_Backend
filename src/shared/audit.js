export const publicUser = (row) => ({
  id: row.id,
  name: row.name,
  email: row.email,
  role: row.role,
  roleName: row.role_name,
  permissions: row.permissions || [],
  active: row.active,
});
export async function audit(db, actorId, action, entityType, entityId) {
  await db.query(
    'INSERT INTO audit_log(actor_id,action,entity_type,entity_id) VALUES($1,$2,$3,$4)',
    [actorId, action, entityType, entityId || null]
  );
}
