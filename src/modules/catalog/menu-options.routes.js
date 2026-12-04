import { Router } from 'express';
import { transaction } from '../../db/pool.js';
import { manage } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { id, parse, menuOptionsSchema } from '../../shared/validation.js';
import { audit } from '../../shared/audit.js';
import { getMenu } from './catalog.repository.js';
export const menuOptionsRouter = Router();
menuOptionsRouter.put('/menu-items/:id/options', manage, async (req, res) => {
  const menuId = parse(id, req.params.id),
    v = parse(menuOptionsSchema, req.body);
  const result = await transaction(async (db) => {
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('tavomint-menu-options'))"
    );
    const parent = (
      await db.query(
        'SELECT id,meal_options FROM menu_items WHERE id=$1 AND NOT archived FOR UPDATE',
        [menuId]
      )
    ).rows[0];
    assert(parent, 404, 'Menu item not found.');
    assert(
      !(v.mealOptions ?? parent.meal_options).combo ||
        (!v.variants.length && !v.addOns.length),
      400,
      'Combos use the sizes of their selected dishes and cannot have separate variants or paid extras.'
    );
    if (v.mealOptions) {
      const choices = [
        ...(v.mealOptions.combo?.choices || []),
        ...(v.mealOptions.complimentary?.choices || []),
      ];
      const menu = await getMenu(db);
      if (v.mealOptions.combo)
        assert(
          !menu.some(
            (m) =>
              m.id !== menuId &&
              [m.mealOptions?.combo, m.mealOptions?.complimentary].some((g) =>
                g?.choices.some((c) => c.menuItemId === menuId)
              )
          ),
          409,
          'This dish is included in an offer. Remove it from those offers before turning it into a combo.'
        );
      for (const choice of choices) {
        const dish = menu.find((m) => m.id === choice.menuItemId);
        assert(
          dish && dish.id !== menuId && !dish.mealOptions?.combo,
          400,
          'Select an existing individual dish, not this item or another combo.'
        );
        assert(
          dish.variants.length
            ? dish.variants.some((o) => o.id === choice.variantId)
            : !choice.variantId,
          400,
          'Select a valid size for every eligible dish.'
        );
      }
      await db.query('UPDATE menu_items SET meal_options=$1 WHERE id=$2', [
        JSON.stringify(v.mealOptions),
        menuId,
      ]);
    }
    const existing = (
      await db.query(
        'SELECT id,kind FROM menu_item_options WHERE menu_item_id=$1',
        [menuId]
      )
    ).rows;
    const all = [
      ...v.variants.map((o) => ({ ...o, kind: 'variant' })),
      ...v.addOns.map((o) => ({ ...o, kind: 'add_on' })),
    ];
    for (const option of all)
      if (option.id)
        assert(
          existing.some((o) => o.id === option.id && o.kind === option.kind),
          400,
          'An option ID does not belong to this menu item.'
        );
    const inventoryIds = [
      ...new Set(
        all.flatMap((o) => (o.recipe || []).map((r) => r.inventoryId))
      ),
    ].sort();
    if (inventoryIds.length)
      assert(
        (
          await db.query(
            'SELECT id FROM inventory WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
            [inventoryIds]
          )
        ).rowCount === inventoryIds.length,
        400,
        'An option recipe references an unknown ingredient.'
      );
    await db.query(
      'UPDATE menu_items SET short_code=$1,service_prices=$2 WHERE id=$3',
      [v.shortCode, JSON.stringify(v.servicePrices), menuId]
    );
    // Existing bill/recipe snapshots are independent. Reinsert retained IDs to allow safe name swaps.
    await db.query('DELETE FROM menu_item_options WHERE menu_item_id=$1', [
      menuId,
    ]);
    for (const option of all) {
      const optionId = (
        await db.query(
          'INSERT INTO menu_item_options(id,menu_item_id,kind,name,price_cents,available,service_prices,inherit_recipe) VALUES(COALESCE($1::uuid,gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8) RETURNING id',
          [
            option.id || null,
            menuId,
            option.kind,
            option.name,
            option.priceCents,
            option.available,
            JSON.stringify(option.servicePrices || {}),
            option.kind === 'variant' && option.recipe === null,
          ]
        )
      ).rows[0].id;
      for (const recipe of option.recipe || [])
        await db.query(
          'INSERT INTO menu_option_recipes(option_id,inventory_id,quantity) VALUES($1,$2,$3)',
          [optionId, recipe.inventoryId, recipe.quantity]
        );
    }
    await audit(db, req.user.id, 'menu.options_updated', 'menu_item', menuId);
    return (await getMenu(db)).find((m) => m.id === menuId);
  });
  res.json(result);
});
