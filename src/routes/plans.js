const { Router } = require("express");
const { getDb } = require("../db");

const router = Router();

const VALID_STATUSES = ["draft", "calculating", "submitted", "approved"];
const STATUS_LABELS = {
  draft: "草拟",
  calculating: "测算完成",
  submitted: "报批",
  approved: "已批复",
};

function calcMarkingArea(seg) {
  const laneLineWidth = 0.15;
  const edgeLineWidth = 0.2;
  const zebraArea = 28;
  const laneLineArea = seg.length * (seg.lane_count - 1) * laneLineWidth;
  const edgeLineArea = seg.length * 2 * edgeLineWidth;
  const zebraTotalArea = seg.zebra_crossing_count * zebraArea;
  return Math.round((laneLineArea + edgeLineArea + zebraTotalArea) * 100) / 100;
}

function enrichPlan(plan) {
  const db = getDb();
  const items = db
    .prepare(
      `
    SELECT pi.*, rs.name AS segment_name, rs.length, rs.lane_count,
           rs.zebra_crossing_count, rs.road_grade,
           m.name AS material_name, m.unit_price, m.anti_slip, m.reflectivity
    FROM plan_items pi
    JOIN road_segments rs ON rs.id = pi.segment_id
    JOIN materials m ON m.id = pi.material_id
    WHERE pi.plan_id = ?
    ORDER BY pi.id
  `,
    )
    .all(plan.id);

  let totalCost = 0;
  let minLifespan = Infinity;
  for (const item of items) {
    const area = calcMarkingArea(item);
    item.marking_area = area;
    totalCost += item.estimated_cost;
    if (item.estimated_lifespan < minLifespan)
      minLifespan = item.estimated_lifespan;
  }

  plan.items = items;
  plan.total_cost = Math.round(totalCost * 100) / 100;
  plan.min_lifespan = minLifespan === Infinity ? 0 : minLifespan;
  plan.status_label = STATUS_LABELS[plan.status] || plan.status;
  plan.budget_remaining =
    Math.round((plan.budget - plan.total_cost) * 100) / 100;
  plan.over_budget = plan.total_cost > plan.budget;

  return plan;
}

router.get("/", (req, res) => {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM plans ORDER BY id").all();
  rows.forEach(enrichPlan);
  res.json(rows);
});

router.get("/:id", (req, res) => {
  const db = getDb();
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "方案不存在" });
  enrichPlan(row);
  res.json(row);
});

router.post("/", (req, res) => {
  const { name, budget } = req.body;
  if (!name) return res.status(400).json({ error: "方案名称为必填项" });
  const db = getDb();
  const r = db
    .prepare("INSERT INTO plans (name, status, budget) VALUES (?, ?, ?)")
    .run(name, "draft", budget || 0);
  const row = db
    .prepare("SELECT * FROM plans WHERE id = ?")
    .get(r.lastInsertRowid);
  enrichPlan(row);
  res.status(201).json(row);
});

router.put("/:id", (req, res) => {
  const { name, budget } = req.body;
  const db = getDb();
  const r = db
    .prepare(
      `
    UPDATE plans SET name=COALESCE(?,name), budget=COALESCE(?,budget) WHERE id=?
  `,
    )
    .run(name, budget, req.params.id);
  if (!r.changes) return res.status(404).json({ error: "方案不存在" });
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  enrichPlan(row);
  res.json(row);
});

router.delete("/:id", (req, res) => {
  const db = getDb();
  const r = db.prepare("DELETE FROM plans WHERE id = ?").run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: "方案不存在" });
  res.json({ deleted: r.changes });
});

router.put("/:id/status", (req, res) => {
  const { status } = req.body;
  if (!status || !VALID_STATUSES.includes(status)) {
    return res.status(400).json({
      error: `状态必须为: ${VALID_STATUSES.join(", ")}`,
      status_labels: STATUS_LABELS,
    });
  }
  const db = getDb();
  const r = db
    .prepare("UPDATE plans SET status = ? WHERE id = ?")
    .run(status, req.params.id);
  if (!r.changes) return res.status(404).json({ error: "方案不存在" });
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  enrichPlan(row);
  res.json(row);
});

router.post("/:id/items", (req, res) => {
  const { segment_id, material_id } = req.body;
  if (!segment_id || !material_id) {
    return res
      .status(400)
      .json({ error: "segment_id 和 material_id 为必填项" });
  }
  const db = getDb();

  const plan = db
    .prepare("SELECT * FROM plans WHERE id = ?")
    .get(req.params.id);
  if (!plan) return res.status(404).json({ error: "方案不存在" });

  const seg = db
    .prepare("SELECT * FROM road_segments WHERE id = ?")
    .get(segment_id);
  if (!seg) return res.status(404).json({ error: "道路段不存在" });

  const mat = db
    .prepare("SELECT * FROM materials WHERE id = ?")
    .get(material_id);
  if (!mat) return res.status(404).json({ error: "材料不存在" });

  const existing = db
    .prepare("SELECT id FROM plan_items WHERE plan_id = ? AND segment_id = ?")
    .get(req.params.id, segment_id);
  if (existing) {
    return res
      .status(409)
      .json({ error: "该道路段已在方案中，如需更换材料请先删除再添加" });
  }

  const area = calcMarkingArea(seg);
  const cost = Math.round(area * mat.unit_price * 100) / 100;

  db.prepare(
    `
    INSERT INTO plan_items (plan_id, segment_id, material_id, estimated_cost, estimated_lifespan)
    VALUES (?, ?, ?, ?, ?)
  `,
  ).run(req.params.id, segment_id, material_id, cost, mat.lifespan);

  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  enrichPlan(row);
  res.status(201).json(row);
});

router.delete("/:id/items/:itemId", (req, res) => {
  const db = getDb();
  const r = db
    .prepare("DELETE FROM plan_items WHERE id = ? AND plan_id = ?")
    .run(req.params.itemId, req.params.id);
  if (!r.changes) return res.status(404).json({ error: "方案明细不存在" });
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  enrichPlan(row);
  res.json(row);
});

router.get("/:id/budget-check", (req, res) => {
  const db = getDb();
  const plan = db
    .prepare("SELECT * FROM plans WHERE id = ?")
    .get(req.params.id);
  if (!plan) return res.status(404).json({ error: "方案不存在" });
  enrichPlan(plan);

  res.json({
    plan_id: plan.id,
    plan_name: plan.name,
    budget: plan.budget,
    total_cost: plan.total_cost,
    budget_remaining: plan.budget_remaining,
    over_budget: plan.over_budget,
    warning: plan.over_budget
      ? `超支警告：总造价 ${plan.total_cost.toLocaleString()} 元超出财政经费 ${plan.budget.toLocaleString()} 元，超出 ${Math.abs(plan.budget_remaining).toLocaleString()} 元`
      : `经费充足：总造价 ${plan.total_cost.toLocaleString()} 元，剩余 ${plan.budget_remaining.toLocaleString()} 元`,
    status: plan.status,
    status_label: plan.status_label,
  });
});

module.exports = router;
