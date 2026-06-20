const { Router } = require("express");
const { getDb, getMaterialPriceAt, getMaterialsPricesAt } = require("../db");

const router = Router();

router.get("/", (req, res) => {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM materials ORDER BY id").all();
  res.json(rows);
});

router.get("/prices-at-date", (req, res) => {
  const { date } = req.query;
  if (!date) {
    return res.status(400).json({ error: "date 参数为必填，格式 YYYY-MM-DD" });
  }
  const materials = getMaterialsPricesAt(date);
  res.json(materials);
});

router.get("/:id", (req, res) => {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM materials WHERE id = ?")
    .get(req.params.id);
  if (!row) return res.status(404).json({ error: "材料不存在" });
  res.json(row);
});

router.get("/:id/price-history", (req, res) => {
  const db = getDb();
  const material = db
    .prepare("SELECT * FROM materials WHERE id = ?")
    .get(req.params.id);
  if (!material) return res.status(404).json({ error: "材料不存在" });

  const history = db
    .prepare(
      `
    SELECT * FROM material_price_history
    WHERE material_id = ?
    ORDER BY change_date DESC, id DESC
  `,
    )
    .all(req.params.id);

  res.json({
    material_id: material.id,
    material_name: material.name,
    current_price: material.unit_price,
    history,
  });
});

router.get("/:id/price-at-date", (req, res) => {
  const { date } = req.query;
  if (!date) {
    return res.status(400).json({ error: "date 参数为必填，格式 YYYY-MM-DD" });
  }
  const db = getDb();
  const material = db
    .prepare("SELECT * FROM materials WHERE id = ?")
    .get(req.params.id);
  if (!material) return res.status(404).json({ error: "材料不存在" });

  const price = getMaterialPriceAt(req.params.id, date);
  res.json({
    material_id: material.id,
    material_name: material.name,
    date,
    unit_price: price !== null ? price : material.unit_price,
    found_in_history: price !== null,
  });
});

router.post("/", (req, res) => {
  const {
    name,
    unit_price,
    lifespan,
    anti_slip,
    reflectivity,
    stock_quantity,
  } = req.body;
  if (!name || unit_price == null || lifespan == null) {
    return res
      .status(400)
      .json({ error: "name, unit_price, lifespan 为必填项" });
  }
  const db = getDb();
  const insertPriceHistory = db.prepare(`
    INSERT INTO material_price_history (material_id, old_price, new_price, change_date, reason)
    VALUES (?, 0, ?, ?, '初始定价')
  `);
  try {
    const r = db
      .prepare(
        `
      INSERT INTO materials (name, unit_price, lifespan, anti_slip, reflectivity, stock_quantity)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        name,
        unit_price,
        lifespan,
        anti_slip || 0,
        reflectivity || 0,
        stock_quantity || 0,
      );
    const today = new Date().toISOString().split("T")[0];
    insertPriceHistory.run(r.lastInsertRowid, unit_price, today);
    res.status(201).json({ id: r.lastInsertRowid });
  } catch (e) {
    if (e.message.includes("UNIQUE"))
      return res.status(409).json({ error: "材料名称已存在" });
    throw e;
  }
});

router.put("/:id", (req, res) => {
  const {
    name,
    unit_price,
    lifespan,
    anti_slip,
    reflectivity,
    stock_quantity,
    reason,
  } = req.body;
  const db = getDb();
  try {
    const current = db
      .prepare("SELECT * FROM materials WHERE id = ?")
      .get(req.params.id);
    if (!current) return res.status(404).json({ error: "材料不存在" });

    const priceChanged =
      unit_price != null && unit_price !== current.unit_price;

    const r = db
      .prepare(
        `
      UPDATE materials SET name=COALESCE(?,name), unit_price=COALESCE(?,unit_price),
        lifespan=COALESCE(?,lifespan), anti_slip=COALESCE(?,anti_slip),
        reflectivity=COALESCE(?,reflectivity), stock_quantity=COALESCE(?,stock_quantity)
      WHERE id=?
    `,
      )
      .run(
        name,
        unit_price,
        lifespan,
        anti_slip,
        reflectivity,
        stock_quantity,
        req.params.id,
      );

    if (priceChanged) {
      const today = new Date().toISOString().split("T")[0];
      db.prepare(
        `
        INSERT INTO material_price_history (material_id, old_price, new_price, change_date, reason)
        VALUES (?, ?, ?, ?, ?)
      `,
      ).run(
        current.id,
        current.unit_price,
        unit_price,
        today,
        reason || "市场价格调整",
      );
    }

    res.json({ updated: r.changes, price_changed: priceChanged });
  } catch (e) {
    if (e.message.includes("UNIQUE"))
      return res.status(409).json({ error: "材料名称已存在" });
    throw e;
  }
});

router.delete("/:id", (req, res) => {
  const db = getDb();
  const r = db.prepare("DELETE FROM materials WHERE id = ?").run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: "材料不存在" });
  res.json({ deleted: r.changes });
});

module.exports = router;
