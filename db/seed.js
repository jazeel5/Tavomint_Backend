import bcrypt from 'bcryptjs';
import { pool, transaction } from '../src/db/pool.js';
import { schemas } from '../src/shared/validation.js';
export async function seed() {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Sample seeding is disabled in production.');
  const email = (process.env.SEED_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD || '';
  const name = process.env.SEED_ADMIN_NAME || 'Restaurant Owner';
  schemas.staff.parse({ name, email, password, role: 'admin' });
  const hash = await bcrypt.hash(password, 12);
  await transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('poss-seed'))");
    await db.query(
      'INSERT INTO users(name,email,password_hash,role) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO NOTHING',
      [name, email, hash, 'admin']
    );
    await db.query(
      'INSERT INTO employees(linked_user_id,name,job_title,active) SELECT id,name,role,active FROM users ON CONFLICT(linked_user_id) DO NOTHING'
    );
    await db.query(
      "INSERT INTO settings(restaurant_name,address,phone,tax_rate_bps) VALUES('The Good Plate','Set your restaurant address in Settings','',500) ON CONFLICT(id) DO NOTHING"
    );
    const categories = [
      ['Starters', '#f59e0b'],
      ['Main course', '#e76f51'],
      ['Breads & rice', '#a78bfa'],
      ['Beverages', '#38bdf8'],
      ['Desserts', '#f472b6'],
    ];
    const categoryIds = new Map();
    for (const [category, color] of categories) {
      await db.query(
        'INSERT INTO categories(name,color) VALUES($1,$2) ON CONFLICT(name) DO NOTHING',
        [category, color]
      );
      categoryIds.set(
        category,
        (await db.query('SELECT id FROM categories WHERE name=$1', [category]))
          .rows[0].id
      );
    }
    const ingredients = [
      ['Paneer', 'kg', 12, 3, 32000],
      ['Chicken', 'kg', 15, 4, 24000],
      ['Basmati rice', 'kg', 30, 8, 14000],
      ['Wheat flour', 'kg', 20, 5, 5500],
      ['Tomatoes', 'kg', 16, 4, 4500],
      ['Onions', 'kg', 20, 5, 3500],
      ['Lentils', 'kg', 18, 4, 12500],
      ['Milk', 'litre', 15, 5, 6200],
      ['Yogurt', 'kg', 8, 2, 8500],
      ['Coffee', 'kg', 2, 0.5, 90000],
      ['Tea leaves', 'kg', 2, 0.5, 40000],
      ['Potatoes', 'kg', 15, 4, 3500],
      ['Sugar', 'kg', 12, 3, 4500],
      ['Lemons', 'piece', 60, 15, 700],
    ];
    const inventoryIds = new Map();
    for (const [ingredient, unit, quantity, threshold, cost] of ingredients) {
      const inserted = await db.query(
        'INSERT INTO inventory(name,unit,quantity,low_stock_threshold,cost_cents) VALUES($1,$2,$3,$4,$5) ON CONFLICT(name) DO NOTHING RETURNING id',
        [ingredient, unit, quantity, threshold, cost]
      );
      const itemId = (
        await db.query('SELECT id FROM inventory WHERE name=$1', [ingredient])
      ).rows[0].id;
      inventoryIds.set(ingredient, itemId);
      if (inserted.rowCount)
        await db.query(
          "INSERT INTO inventory_movements(inventory_id,quantity,reason) VALUES($1,$2,'Sample opening stock')",
          [itemId, quantity]
        );
    }
    const menu = [
      [
        'Paneer Tikka',
        'Starters',
        24900,
        true,
        '🧀',
        'Smoky tandoori paneer with peppers and mint chutney.',
        [
          ['Paneer', 0.18],
          ['Yogurt', 0.05],
          ['Onions', 0.05],
        ],
      ],
      [
        'Crispy Samosa',
        'Starters',
        7900,
        true,
        '🥟',
        'Two golden samosas with spiced potato filling.',
        [
          ['Potatoes', 0.12],
          ['Wheat flour', 0.08],
        ],
      ],
      [
        'Chicken Tikka',
        'Starters',
        29900,
        false,
        '🍗',
        'Chargrilled chicken with house spices.',
        [
          ['Chicken', 0.2],
          ['Yogurt', 0.06],
        ],
      ],
      [
        'Masala Fries',
        'Starters',
        12900,
        true,
        '🍟',
        'Crisp fries tossed in our signature seasoning.',
        [['Potatoes', 0.2]],
      ],
      [
        'Butter Chicken',
        'Main course',
        34900,
        false,
        '🍛',
        'Tender chicken in a rich tomato cream gravy.',
        [
          ['Chicken', 0.2],
          ['Tomatoes', 0.15],
          ['Milk', 0.05],
        ],
      ],
      [
        'Paneer Butter Masala',
        'Main course',
        28900,
        true,
        '🥘',
        'Soft paneer in a comforting buttery tomato sauce.',
        [
          ['Paneer', 0.18],
          ['Tomatoes', 0.15],
          ['Milk', 0.05],
        ],
      ],
      [
        'Dal Tadka',
        'Main course',
        19900,
        true,
        '🍲',
        'Yellow lentils tempered with fragrant spices.',
        [
          ['Lentils', 0.12],
          ['Tomatoes', 0.05],
          ['Onions', 0.05],
        ],
      ],
      [
        'Chicken Biryani',
        'Breads & rice',
        29900,
        false,
        '🍚',
        'Fragrant basmati layered with spiced chicken.',
        [
          ['Basmati rice', 0.18],
          ['Chicken', 0.15],
          ['Yogurt', 0.05],
          ['Onions', 0.08],
        ],
      ],
      [
        'Veg Biryani',
        'Breads & rice',
        22900,
        true,
        '🥗',
        'Seasonal vegetables and aromatic basmati rice.',
        [
          ['Basmati rice', 0.18],
          ['Potatoes', 0.08],
          ['Onions', 0.05],
        ],
      ],
      [
        'Butter Naan',
        'Breads & rice',
        5900,
        true,
        '🫓',
        'Soft tandoor bread brushed with butter.',
        [
          ['Wheat flour', 0.08],
          ['Milk', 0.02],
        ],
      ],
      [
        'Jeera Rice',
        'Breads & rice',
        14900,
        true,
        '🍚',
        'Fluffy basmati rice tempered with cumin.',
        [['Basmati rice', 0.15]],
      ],
      [
        'Masala Chai',
        'Beverages',
        4900,
        true,
        '☕',
        'Freshly brewed tea with warming spices.',
        [
          ['Tea leaves', 0.005],
          ['Milk', 0.12],
          ['Sugar', 0.015],
        ],
      ],
      [
        'Cold Coffee',
        'Beverages',
        12900,
        true,
        '🧋',
        'Chilled, creamy coffee blended to order.',
        [
          ['Coffee', 0.01],
          ['Milk', 0.2],
          ['Sugar', 0.025],
        ],
      ],
      [
        'Fresh Lime Soda',
        'Beverages',
        8900,
        true,
        '🍋',
        'A refreshing lime cooler, sweet and tangy.',
        [
          ['Lemons', 1],
          ['Sugar', 0.02],
        ],
      ],
      [
        'Sweet Lassi',
        'Beverages',
        9900,
        true,
        '🥛',
        'Traditional chilled yogurt drink.',
        [
          ['Yogurt', 0.2],
          ['Sugar', 0.025],
        ],
      ],
      [
        'Gulab Jamun',
        'Desserts',
        9900,
        true,
        '🍮',
        'Two warm milk dumplings in fragrant sugar syrup.',
        [
          ['Milk', 0.1],
          ['Wheat flour', 0.02],
          ['Sugar', 0.06],
        ],
      ],
      [
        'Rice Kheer',
        'Desserts',
        11900,
        true,
        '🍨',
        'Slow-cooked rice pudding, lightly sweetened.',
        [
          ['Basmati rice', 0.04],
          ['Milk', 0.2],
          ['Sugar', 0.035],
        ],
      ],
    ];
    for (const [
      item,
      category,
      price,
      isVeg,
      emoji,
      description,
      recipe,
    ] of menu) {
      if (
        (await db.query('SELECT id FROM menu_items WHERE name=$1', [item]))
          .rowCount
      )
        continue;
      const result = await db.query(
        'INSERT INTO menu_items(category_id,name,description,price_cents,is_veg,emoji) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
        [categoryIds.get(category), item, description, price, isVeg, emoji]
      );
      for (const [ingredient, quantity] of recipe)
        await db.query(
          'INSERT INTO recipes(menu_item_id,inventory_id,quantity) VALUES($1,$2,$3)',
          [result.rows[0].id, inventoryIds.get(ingredient), quantity]
        );
    }
    for (let n = 1; n <= 10; n++)
      await db.query(
        'INSERT INTO dining_tables(name,area,seats) VALUES($1,$2,$3) ON CONFLICT(name) DO NOTHING',
        [
          `T${String(n).padStart(2, '0')}`,
          n <= 6 ? 'Main hall' : 'Terrace',
          n === 5 || n === 6 ? 6 : n > 8 ? 2 : 4,
        ]
      );
    for (const customer of ['Aarav Sharma', 'Meera Patel', 'Rohan Iyer'])
      await db.query(
        'INSERT INTO customers(name) SELECT $1 WHERE NOT EXISTS(SELECT 1 FROM customers WHERE name=$1)',
        [customer]
      );
  });
  console.log(
    'Sample catalog ready. No orders, sales, or payment records were created. Existing admin credentials were preserved.'
  );
}
if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  try {
    await seed();
  } catch (error) {
    console.error('Seed failed:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
