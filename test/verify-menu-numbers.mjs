import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export async function verifyMenuNumbers({ test, appPool }) {
  await test('Menu numbers backfill deterministically and stay stable and isolated per company', async () => {
    const sql = await readFile(
      new URL('../db/migrations/028_menu_item_numbers.sql', import.meta.url),
      'utf8'
    );
    const db = await appPool.connect();
    await db.query('BEGIN');
    try {
      for (const schema of ['number_test_one', 'number_test_two']) {
        await db.query(`CREATE SCHEMA ${schema}`);
        await db.query(`SET LOCAL search_path TO ${schema}, pg_catalog`);
        await db.query(
          'CREATE TABLE menu_items (id integer PRIMARY KEY, name text NOT NULL)'
        );
        await db.query(
          "INSERT INTO menu_items VALUES (1,'Tea'),(2,'Biryani'),(3,'Coffee')"
        );
        await db.query(sql);
        const numbers = (
          await db.query('SELECT id,item_number FROM menu_items ORDER BY id')
        ).rows;
        assert.deepEqual(numbers, [
          { id: 1, item_number: 3 },
          { id: 2, item_number: 1 },
          { id: 3, item_number: 2 },
        ]);
        await db.query("UPDATE menu_items SET name='A new name' WHERE id=1");
        await db.query('DELETE FROM menu_items WHERE id=2');
        assert.equal(
          (
            await db.query(
              "INSERT INTO menu_items(id,name) VALUES (4,'New dish') RETURNING item_number"
            )
          ).rows[0].item_number,
          4
        );
        assert.equal(
          (await db.query('SELECT item_number FROM menu_items WHERE id=1'))
            .rows[0].item_number,
          3
        );
        await db.query('SAVEPOINT duplicate_number');
        await assert.rejects(
          db.query(
            "INSERT INTO menu_items(id,name,item_number) VALUES(5,'Duplicate',3)"
          ),
          { code: '23505' }
        );
        await db.query('ROLLBACK TO SAVEPOINT duplicate_number');
      }
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });
}
