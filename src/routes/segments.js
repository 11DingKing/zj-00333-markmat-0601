const { Router } = require("express");
const { getDb } = require("../db");

const router = Router();

function calcMarkingArea(seg) {
  const laneLineWidth = 0.15;
  const edgeLineWidth = 0.2;
  const zebraArea = 28;
  const laneLineArea = seg.length * (seg.lane_count - 1) * laneLineWidth;
  const edgeLineArea = seg.length * 2 * edgeLineWidth;
  const zebraTotalArea = seg.zebra_crossing_count * zebraArea;
  return Math.round((laneLineArea + edgeLineArea + zebraTotalArea) * 100) / 100;
}

function enrichSegment(seg) {
  seg.marking_area = calcMarkingArea(seg);
  return seg;
}

router.get("/", (req, res) => {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM road_segments ORDER BY id").all();
  rows.forEach(enrichSegment);
  res.json(rows);
});

router.get("/:id", (req, res) => {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM road_segments WHERE id = ?")
    .get(req.params.id);
  if (!row) return res.status(404).json({ error: "道路段不存在" });
  enrichSegment(row);
  res.json(row);
});

router.post("/", (req, res) => {
  const { name, length, lane_count, zebra_crossing_count, road_grade } =
    req.body;
  if (!name || length == null || lane_count == null || !road_grade) {
    return res
      .status(400)
      .json({ error: "name, length, lane_count, road_grade 为必填项" });
  }
  const db = getDb();
  const r = db
    .prepare(
      `
    INSERT INTO road_segments (name, length, lane_count, zebra_crossing_count, road_grade)
    VALUES (?, ?, ?, ?, ?)
  `,
    )
    .run(name, length, lane_count, zebra_crossing_count || 0, road_grade);
  const row = db
    .prepare("SELECT * FROM road_segments WHERE id = ?")
    .get(r.lastInsertRowid);
  enrichSegment(row);
  res.status(201).json(row);
});

router.put("/:id", (req, res) => {
  const { name, length, lane_count, zebra_crossing_count, road_grade } =
    req.body;
  const db = getDb();
  const r = db
    .prepare(
      `
    UPDATE road_segments SET name=COALESCE(?,name), length=COALESCE(?,length),
      lane_count=COALESCE(?,lane_count),
      zebra_crossing_count=COALESCE(?,zebra_crossing_count),
      road_grade=COALESCE(?,road_grade)
    WHERE id=?
  `,
    )
    .run(
      name,
      length,
      lane_count,
      zebra_crossing_count,
      road_grade,
      req.params.id,
    );
  if (!r.changes) return res.status(404).json({ error: "道路段不存在" });
  const row = db
    .prepare("SELECT * FROM road_segments WHERE id = ?")
    .get(req.params.id);
  enrichSegment(row);
  res.json(row);
});

router.delete("/:id", (req, res) => {
  const db = getDb();
  const r = db
    .prepare("DELETE FROM road_segments WHERE id = ?")
    .run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: "道路段不存在" });
  res.json({ deleted: r.changes });
});

router.get("/:id/cost-estimates", (req, res) => {
  const db = getDb();
  const seg = db
    .prepare("SELECT * FROM road_segments WHERE id = ?")
    .get(req.params.id);
  if (!seg) return res.status(404).json({ error: "道路段不存在" });

  const area = calcMarkingArea(seg);
  const materials = db.prepare("SELECT * FROM materials ORDER BY id").all();

  const estimates = materials.map((mat) => ({
    material_id: mat.id,
    material_name: mat.name,
    marking_area: area,
    unit_price: mat.unit_price,
    estimated_cost: Math.round(area * mat.unit_price * 100) / 100,
    estimated_lifespan: mat.lifespan,
    anti_slip: mat.anti_slip,
    reflectivity: mat.reflectivity,
  }));

  res.json({
    segment: {
      id: seg.id,
      name: seg.name,
      length: seg.length,
      lane_count: seg.lane_count,
      zebra_crossing_count: seg.zebra_crossing_count,
      road_grade: seg.road_grade,
      marking_area: area,
    },
    estimates,
  });
});

module.exports = router;
