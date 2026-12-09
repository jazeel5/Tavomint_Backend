import { Router } from 'express';
import { pool, transaction } from '../../db/pool.js';
import { roles } from '../auth/auth.js';
import { parse } from '../../shared/validation.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { appearanceSchema, parseStoredAppearance } from './appearance.js';

export const appearancePublicRouter = Router();
export const appearanceRouter = Router();

appearancePublicRouter.get('/', async (req, res) => {
  const { rows } = await pool.query(
    'SELECT app_appearance FROM settings WHERE id=true'
  );
  assert(rows[0], 503, 'Restaurant settings are not available.');
  res.json(parseStoredAppearance(rows[0].app_appearance));
});

appearanceRouter.put('/', roles('admin'), async (req, res) => {
  const appearance = parse(appearanceSchema, req.body);
  await transaction(async (db) => {
    const result = await db.query(
      'UPDATE settings SET app_appearance=$1::jsonb WHERE id=true',
      [JSON.stringify(appearance)]
    );
    assert(result.rowCount, 503, 'Restaurant settings are not available.');
    await audit(db, req.user.id, 'appearance.updated', 'settings');
  });
  res.json(appearance);
});
