import { ZodError } from 'zod';
import { SchemaMismatchError } from '../../db/schema-state.js';
export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof SchemaMismatchError) {
    console.error('Database update required:', {
      pending: error.state.pending,
      mismatched: error.state.mismatched,
    });
    return res.status(503).json({
      error: {
        code: 'DATABASE_UPDATE_REQUIRED',
        message:
          'The restaurant database needs an update. Ask an administrator to finish the deployment, then retry.',
      },
    });
  }
  if (error.code === 'ENOENT')
    return res.status(404).json({ error: { message: 'Resource not found.' } });
  if (error.code === '57014' || error.code === '55P03')
    return res.status(503).json({
      error: {
        message: 'The database is busy. Please retry the same request shortly.',
      },
    });
  if (error.type === 'entity.parse.failed')
    return res
      .status(400)
      .json({ error: { message: 'Request body must contain valid JSON.' } });
  if (error instanceof ZodError)
    return res.status(400).json({
      error: {
        message: 'Please check the submitted information.',
        details: error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      },
    });
  if (error.status && error.status >= 400 && error.status < 500)
    return res.status(error.status).json({
      error: {
        message: error.message,
        ...(typeof error.publicCode === 'string' &&
        /^[A-Z_]{1,64}$/.test(error.publicCode)
          ? { code: error.publicCode }
          : {}),
        ...(error.details ? { details: error.details } : {}),
      },
    });
  if (error.code === '23505')
    return res.status(409).json({
      error: {
        message:
          error.constraint === 'menu_items_shortcode_unique'
            ? 'This menu code is already used by another item. Choose a different code.'
            : 'A record with those details already exists, or the table already has an active order.',
      },
    });
  if (error.code === '23503')
    return res.status(409).json({
      error: {
        message:
          'This record is referenced elsewhere, or a selected record no longer exists.',
      },
    });
  if (error.code === '23514' || error.code === '22003')
    return res.status(400).json({
      error: {
        message: 'The submitted values are outside the supported range.',
      },
    });
  if (error.code === '40P01' || error.code === '40001')
    return res.status(409).json({
      error: {
        message:
          'Another operation changed this record. Refresh and try again.',
      },
    });
  console.error('Request failed:', {
    method: req.method,
    path: req.path.startsWith('/api/guest/')
      ? '/api/guest/[redacted]'
      : req.path,
    code: error.code || error.name,
  });
  res.status(500).json({
    error: { message: 'An unexpected error occurred. Please try again.' },
  });
}
