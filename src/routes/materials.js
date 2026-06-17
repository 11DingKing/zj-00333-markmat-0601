const { Router } = require("express");
const { getDb } = require("../db");

const router = Router();

router.get("/", (req, res) => {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM materials ORDER BY id").all();
  res.json(rows);
});

router.get("/:id", (req, res) => {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM materials WHERE id = ?")
    .get(req.params.id);
  if (!row) return res.status(404).json({ error: "材料不存在" });
  res.json(row);
});

router.post("/", (req, res) => {
  const { name, unit_price, lifespan, anti_slip, reflectivity } = req.body;
  if (!name || unit_price == null || lifespan == null) {
    return res
      .status(400)
      .json({ error: "name, unit_price, lifespan 为必填项" });
  }
  const db = getDb();
  try {
    const r = db
      .prepare(
        `
      INSERT INTO materials (name, unit_price, lifespan, anti_slip, reflectivity)
      VALUES (?, ?, ?, ?, ?)
    `,
      )
      .run(name, unit_price, lifespan, anti_slip || 0, reflectivity || 0);
    res.status(201).json({ id: r.lastInsertRowid });
  } catch (e) {
    if (e.message.includes("UNIQUE"))
      return res.status(409).json({ error: "材料名称已存在" });
    throw e;
  }
});

router.put("/:id", (req, res) => {
  const { name, unit_price, lifespan, anti_slip, reflectivity } = req.body;
  const db = getDb();
  try {
    const r = db
      .prepare(
        `
      UPDATE materials SET name=COALESCE(?,name), unit_price=COALESCE(?,unit_price),
        lifespan=COALESCE(?,lifespan), anti_slip=COALESCE(?,anti_slip),
        reflectivity=COALESCE(?,reflectivity)
      WHERE id=?
    `,
      )
      .run(name, unit_price, lifespan, anti_slip, reflectivity, req.params.id);
    if (!r.changes) return res.status(404).json({ error: "材料不存在" });
    res.json({ updated: r.changes });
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
