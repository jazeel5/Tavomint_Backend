import { randomUUID } from 'node:crypto';
import { assert } from '../../shared/domain.js';

// One bill line per actual dish keeps kitchen routing, stock and item reports
// accurate. A fixed combo price is allocated in whole paise across its dishes.
export function allocateMealPrice(total, count) {
  return Array.from(
    { length: count },
    (_, i) => Math.floor(total / count) + (i < total % count ? 1 : 0)
  );
}
export async function prepareMealItems(db, inputItems, type, prepareSingle) {
  const parentIds = [...new Set(inputItems.map((i) => i.menuItemId))].sort();
  const snapshot = (
    await db.query(
      'SELECT id,meal_options FROM menu_items WHERE id=ANY($1::uuid[])',
      [parentIds]
    )
  ).rows;
  const ids = [
    ...new Set([
      ...parentIds,
      ...snapshot.flatMap((m) =>
        [m.meal_options.combo, m.meal_options.complimentary].flatMap((g) =>
          (g?.choices || []).map((c) => c.menuItemId)
        )
      ),
    ]),
  ].sort();
  const rows = (
    await db.query(
      'SELECT id,name,price_cents,service_prices,meal_options,available,archived FROM menu_items WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
      [ids]
    )
  ).rows;
  const menu = new Map(rows.map((m) => [m.id, m]));
  for (const old of snapshot)
    assert(
      JSON.stringify(old.meal_options) ===
        JSON.stringify(menu.get(old.id)?.meal_options),
      409,
      'The menu offer changed. Refresh the menu and choose again.'
    );
  const flat = [],
    prices = new Map();
  for (const [sourceIndex, source] of inputItems.entries()) {
    const input = { ...source, sourceIndex };
    const parent = menu.get(input.menuItemId);
    assert(
      parent && parent.available && !parent.archived,
      409,
      'A selected menu item is unavailable. Refresh the menu.'
    );
    const config = parent.meal_options;
    const selected = (kind, selections) => {
      const group = config[kind];
      const count = selections.reduce((sum, c) => sum + c.quantity, 0);
      assert(
        group
          ? count <= group.count &&
              (!(kind === 'combo' || group.required) || count === group.count)
          : !count,
        400,
        `${parent.name}: ${kind === 'combo' ? 'choose exactly' : 'choose up to'} ${group?.count || 0} ${kind} dishes.`
      );
      return selections.flatMap((s) => {
        const choice = group?.choices.find((c) => c.id === s.choiceId),
          dish = menu.get(choice?.menuItemId);
        assert(
          choice && dish && dish.id !== parent.id && !dish.meal_options.combo,
          409,
          'A selected offer dish changed or is unavailable. Refresh the menu.'
        );
        return Array.from({ length: s.quantity }, () => ({
          menuItemId: choice.menuItemId,
          variantId: choice.variantId,
          addOnIds: [],
          quantity: input.quantity,
          notes: input.notes,
          sourceIndex,
        }));
      });
    };
    const paid = selected('combo', input.comboChoices || []);
    const free = selected('complimentary', input.complimentaryChoices || []);
    if (!config.combo && !free.length) {
      flat.push(input);
      continue;
    }
    assert(
      !config.combo || (!input.variantId && !input.addOnIds?.length),
      400,
      'Choose portions on the combo dishes, not on the offer.'
    );
    const meal = {
      id: randomUUID(),
      menuItemId: parent.id,
      name: parent.name,
      isCombo: !!config.combo,
      quantity: input.quantity,
    };
    if (config.combo) {
      const price = parent.service_prices?.[type] ?? parent.price_cents;
      const allocations = allocateMealPrice(price, paid.length);
      paid.forEach((line, index) => {
        prices.set(flat.length, allocations[index]);
        flat.push({ ...line, meal });
      });
    } else flat.push({ ...input, meal });
    free.forEach((line) => {
      prices.set(flat.length, 0);
      flat.push({ ...line, meal, isComplimentary: true });
    });
  }
  assert(
    flat.length <= 500,
    400,
    'An order can contain at most 500 dish lines.'
  );
  const prepared = await prepareSingle(db, flat, type);
  prepared.items.forEach((item, index) => {
    if (prices.has(index)) item.unitPriceCents = prices.get(index);
  });
  const combined = [];
  for (const item of prepared.items) {
    const same =
      item.meal &&
      combined.find(
        (line) =>
          line.meal?.id === item.meal.id &&
          line.menuItemId === item.menuItemId &&
          line.variantId === item.variantId &&
          line.isComplimentary === item.isComplimentary &&
          line.unitPriceCents === item.unitPriceCents &&
          line.quantity + item.quantity <= 99
      );
    if (!same) {
      combined.push(item);
      continue;
    }
    same.quantity += item.quantity;
    for (const stock of item.stock) {
      const existing = same.stock.find(
        (s) => s.inventoryId === stock.inventoryId
      );
      if (existing)
        existing.quantity =
          Math.round((existing.quantity + stock.quantity) * 1000) / 1000;
      else same.stock.push(stock);
    }
  }
  return { ...prepared, items: combined };
}
// An offer's price/free entitlement cannot be separated from its dishes.
// Select a line to act on the entire offer, including its complimentary items.
export function expandMealSelection(lines, selectedIds) {
  const selected = new Set(selectedIds);
  const groups = new Set(
    lines
      .filter((l) => selected.has(l.id) && l.meal_snapshot)
      .map((l) => l.meal_snapshot.id)
  );
  for (const line of lines)
    if (groups.has(line.meal_snapshot?.id)) selected.add(line.id);
  return [...selected];
}
