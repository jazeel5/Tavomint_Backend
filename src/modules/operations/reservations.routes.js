import { Router } from 'express';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { roles } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import {
  operationsSchemas,
  uuid,
  reservationStates,
} from './operations.schemas.js';
import { assertReservationTransition } from './operations.domain.js';
import { range } from './operations.helpers.js';
export const reservationsRouter = Router();
const floor = roles('admin', 'manager', 'cashier', 'waiter');
const reservationSelect = `SELECT r.id,r.guest_name AS "guestName",r.phone,r.customer_id AS "customerId",r.table_id AS "tableId",t.name AS "tableName",r.party_size AS "partySize",r.starts_at AS "startAt",r.ends_at AS "endAt",(EXTRACT(EPOCH FROM (r.ends_at-r.starts_at))/60)::integer AS "durationMinutes",r.status,r.notes,r.created_at AS "createdAt",r.updated_at AS "updatedAt" FROM reservations r LEFT JOIN dining_tables t ON t.id=r.table_id`;
async function getReservation(db, id) {
  const { rows } = await db.query(`${reservationSelect} WHERE r.id=$1`, [id]);
  assert(rows[0], 404, 'Reservation not found.');
  return rows[0];
}
async function validateReservation(
  db,
  value,
  reservationId = null,
  oldTableId = null
) {
  if (value.customerId)
    assert(
      (
        await db.query('SELECT id FROM customers WHERE id=$1', [
          value.customerId,
        ])
      ).rowCount,
      404,
      'Customer not found.'
    );
  const tableIds = [
    ...new Set([value.tableId, oldTableId].filter(Boolean)),
  ].sort();
  const { rows } = await db.query(
    'SELECT id,seats FROM dining_tables WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [tableIds]
  );
  assert(rows.length === tableIds.length, 404, 'Table not found.');
  const start = new Date(value.startAt);
  const end = new Date(start.getTime() + value.durationMinutes * 60000);
  if (value.tableId && ['booked', 'seated'].includes(value.status)) {
    const table = rows.find((row) => row.id === value.tableId);
    assert(
      table.seats >= value.partySize,
      409,
      'This table does not have enough seats.'
    );
    const overlap = await db.query(
      `SELECT id FROM reservations WHERE table_id=$1 AND status IN ('booked','seated') AND starts_at<$3 AND ends_at>$2 AND ($4::uuid IS NULL OR id<>$4)`,
      [value.tableId, start, end, reservationId]
    );
    assert(
      !overlap.rowCount,
      409,
      'This table already has an overlapping reservation.'
    );
    if (value.status === 'seated') {
      const seated = await db.query(
        "SELECT id FROM reservations WHERE table_id=$1 AND status='seated' AND ($2::uuid IS NULL OR id<>$2)",
        [value.tableId, reservationId]
      );
      assert(
        !seated.rowCount,
        409,
        'Complete the previous seated reservation before seating another party at this table.'
      );
    }
  }
  assert(
    value.status !== 'seated' || value.tableId,
    400,
    'Assign a table before seating the guests.'
  );
  return { start, end };
}
reservationsRouter.get('/reservations', floor, async (req, res) => {
  const { from, to } = range(req.query);
  const status = req.query.status
    ? reservationStates.parse(req.query.status)
    : null;
  const { rows } = await pool.query(
    `${reservationSelect} WHERE ($1::date IS NULL OR r.starts_at>=($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')) AND ($2::date IS NULL OR r.starts_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')) AND ($3::text IS NULL OR r.status=$3) ORDER BY r.starts_at DESC LIMIT 500`,
    [from, to, status]
  );
  res.json(rows);
});
reservationsRouter.post('/reservations', floor, async (req, res) => {
  const value = operationsSchemas.reservation.parse(req.body);
  assert(
    value.status === 'booked',
    400,
    'A new reservation must start as booked.'
  );
  const result = await transaction(async (db) => {
    const { start, end } = await validateReservation(db, value);
    const { rows } = await db.query(
      'INSERT INTO reservations(guest_name,phone,customer_id,table_id,party_size,starts_at,ends_at,status,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
      [
        value.guestName,
        value.phone,
        value.customerId || null,
        value.tableId || null,
        value.partySize,
        start,
        end,
        value.status,
        value.notes,
        req.user.id,
      ]
    );
    await audit(
      db,
      req.user.id,
      'reservation.created',
      'reservation',
      rows[0].id
    );
    return getReservation(db, rows[0].id);
  });
  res.status(201).json(result);
});
reservationsRouter.put('/reservations/:id', floor, async (req, res) => {
  const reservationId = uuid.parse(req.params.id),
    value = operationsSchemas.reservation.parse(req.body);
  const result = await transaction(async (db) => {
    const old = (
      await db.query('SELECT * FROM reservations WHERE id=$1 FOR UPDATE', [
        reservationId,
      ])
    ).rows[0];
    assert(old, 404, 'Reservation not found.');
    assertReservationTransition(old.status, value.status);
    if (old.status === 'seated')
      assert(
        old.table_id === (value.tableId || null) &&
          new Date(old.starts_at).getTime() ===
            new Date(value.startAt).getTime(),
        409,
        'A seated reservation cannot be rescheduled or transferred.'
      );
    const { start, end } = await validateReservation(
      db,
      value,
      reservationId,
      old.table_id
    );
    if (old.status !== 'seated' && value.status === 'seated') {
      const occupied = await db.query(
        "SELECT id FROM orders WHERE COALESCE(table_id,service_table_id)=$1 AND status IN ('open','preparing','ready')",
        [value.tableId]
      );
      assert(
        !occupied.rowCount,
        409,
        'Settle the current table order before seating this reservation.'
      );
    }
    await db.query(
      'UPDATE reservations SET guest_name=$1,phone=$2,customer_id=$3,table_id=$4,party_size=$5,starts_at=$6,ends_at=$7,status=$8,notes=$9,updated_at=now() WHERE id=$10',
      [
        value.guestName,
        value.phone,
        value.customerId || null,
        value.tableId || null,
        value.partySize,
        start,
        end,
        value.status,
        value.notes,
        reservationId,
      ]
    );
    await audit(
      db,
      req.user.id,
      'reservation.updated',
      'reservation',
      reservationId
    );
    return getReservation(db, reservationId);
  });
  res.json(result);
});
reservationsRouter.patch(
  '/reservations/:id/status',
  floor,
  async (req, res) => {
    const reservationId = uuid.parse(req.params.id),
      value = z.object({ status: reservationStates }).strict().parse(req.body);
    const result = await transaction(async (db) => {
      const row = (
        await db.query('SELECT * FROM reservations WHERE id=$1 FOR UPDATE', [
          reservationId,
        ])
      ).rows[0];
      assert(row, 404, 'Reservation not found.');
      assertReservationTransition(row.status, value.status);
      if (value.status === 'seated' && row.status !== 'seated') {
        await validateReservation(
          db,
          { ...(await getReservation(db, reservationId)), status: 'seated' },
          reservationId,
          row.table_id
        );
        const occupied = await db.query(
          "SELECT id FROM orders WHERE COALESCE(table_id,service_table_id)=$1 AND status IN ('open','preparing','ready')",
          [row.table_id]
        );
        assert(
          !occupied.rowCount,
          409,
          'Settle the current table order before seating this reservation.'
        );
      }
      await db.query(
        'UPDATE reservations SET status=$1,updated_at=now() WHERE id=$2',
        [value.status, reservationId]
      );
      await audit(
        db,
        req.user.id,
        `reservation.${value.status}`,
        'reservation',
        reservationId
      );
      return getReservation(db, reservationId);
    });
    res.json(result);
  }
);
