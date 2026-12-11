import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { assert } from '../../shared/domain.js';
import { id, parse } from '../../shared/validation.js';
import { audit } from '../../shared/audit.js';
import { permissionCatalog, permissionKeys } from './permissions.js';

export const accessRouter = Router();
const fields = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(''),
  permissions: z
    .array(z.enum(permissionKeys))
    .max(permissionKeys.length)
    .refine(
      (values) => new Set(values).size === values.length,
      'Select each permission only once.'
    )
    .refine(
      (values) =>
        values.every((key) =>
          permissionCatalog
            .find((p) => p.key === key)
            .requires.every((required) => values.includes(required))
        ),
      'Include the required permissions for each selected feature.'
    ),
};
const createSchema = z.object(fields).strict();
const updateSchema = z
  .object({ ...fields, revision: z.number().int().positive() })
  .strict();
const columns =
  'id,key,name,description,permissions,built_in AS "builtIn",revision';
async function uniqueName(db, name, roleId = null) {
  assert(
    !(
      await db.query(
        'SELECT 1 FROM access_roles WHERE lower(btrim(name))=lower($1) AND ($2::uuid IS NULL OR id<>$2)',
        [name, roleId]
      )
    ).rowCount,
    409,
    'A role with this name already exists.'
  );
}
accessRouter.get('/', async (req, res) => {
  const roles = (
    await pool.query(
      `SELECT ${columns},(SELECT count(*)::integer FROM users u WHERE u.role=r.key) AS "staffCount" FROM access_roles r ORDER BY built_in DESC,created_at,name`
    )
  ).rows;
  res.json({
    roles,
    permissions: permissionCatalog.map(
      ({ defaultRoles, ...permission }) => permission
    ),
  });
});
accessRouter.post('/', async (req, res) => {
  const input = parse(createSchema, req.body);
  const role = await transaction(
    async (db) => {
      await uniqueName(db, input.name);
      const row = (
        await db.query(
          `INSERT INTO access_roles(key,name,description,permissions) VALUES($1,$2,$3,$4) RETURNING ${columns}`,
          [
            `custom_${randomUUID()}`,
            input.name,
            input.description,
            input.permissions,
          ]
        )
      ).rows[0];
      await audit(db, req.user.id, 'role.created', 'access_role', row.id);
      return { ...row, staffCount: 0 };
    },
    { accessChange: true }
  );
  res.status(201).json(role);
});
accessRouter.put('/:id', async (req, res) => {
  const roleId = parse(id, req.params.id),
    input = parse(updateSchema, req.body);
  const result = await transaction(
    async (db) => {
      const current = (
        await db.query('SELECT * FROM access_roles WHERE id=$1 FOR UPDATE', [
          roleId,
        ])
      ).rows[0];
      assert(current, 404, 'Role not found.');
      assert(
        current.key !== 'admin',
        403,
        'Administrator access is protected and cannot be changed.'
      );
      assert(
        current.revision === input.revision,
        409,
        'This role changed. Reload the roles and try again.'
      );
      await uniqueName(db, input.name, roleId);
      const role = (
        await db.query(
          `UPDATE access_roles SET name=$2,description=$3,permissions=$4,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING ${columns}`,
          [roleId, input.name, input.description, input.permissions]
        )
      ).rows[0];
      // Revocation also invalidates old sessions and transactions that were waiting.
      const members = await db.query(
        'UPDATE users SET session_version=session_version+1 WHERE role=$1 RETURNING id',
        [current.key]
      );
      await db.query(
        "DELETE FROM public.sessions WHERE sess->>'userId'=ANY($1::text[])",
        [members.rows.map((r) => r.id)]
      );
      await audit(db, req.user.id, 'role.updated', 'access_role', roleId);
      return { ...role, staffCount: members.rowCount };
    },
    { accessChange: true }
  );
  res.json(result);
});
accessRouter.delete('/:id', async (req, res) => {
  const roleId = parse(id, req.params.id);
  await transaction(
    async (db) => {
      const role = (
        await db.query('SELECT * FROM access_roles WHERE id=$1 FOR UPDATE', [
          roleId,
        ])
      ).rows[0];
      assert(role, 404, 'Role not found.');
      assert(!role.built_in, 409, 'Built-in roles cannot be deleted.');
      assert(
        !(
          await db.query('SELECT 1 FROM users WHERE role=$1 LIMIT 1', [
            role.key,
          ])
        ).rowCount,
        409,
        'Assign all staff, including inactive staff, to another role before deleting this role.'
      );
      await db.query('DELETE FROM access_roles WHERE id=$1', [roleId]);
      await audit(db, req.user.id, 'role.deleted', 'access_role', roleId);
    },
    { accessChange: true }
  );
  res.json({ ok: true });
});
