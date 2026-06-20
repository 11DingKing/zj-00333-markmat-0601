const { Router } = require("express");
const {
  getDb,
  getMaterialPriceAt,
  calcMarkingArea,
  calcSegmentCostEstimate,
  calcPlanCostEstimate,
  calcPlanMaterialSummary,
  calcMultiPlanMaterialSummary,
} = require("../db");

const router = Router();

const VALID_STATUSES = ["draft", "calculating", "submitted", "approved"];
const STATUS_LABELS = {
  draft: "草拟",
  calculating: "测算完成",
  submitted: "报批",
  approved: "已批复",
};

const STATUS_TRANSITIONS = {
  draft: ["calculating"],
  calculating: ["draft", "submitted"],
  submitted: ["calculating", "approved"],
  approved: ["submitted"],
};

function canTransitionStatus(from, to) {
  const allowed = STATUS_TRANSITIONS[from];
  return allowed && allowed.includes(to);
}

function enrichPlan(plan, priceDate) {
  const estimate = calcPlanCostEstimate(plan.id, priceDate);
  plan.items = estimate.items;
  plan.total_cost = estimate.total_cost;
  plan.min_lifespan = estimate.min_lifespan;
  plan.status_label = STATUS_LABELS[plan.status] || plan.status;
  plan.budget_remaining =
    Math.round((plan.budget - plan.total_cost) * 100) / 100;
  plan.over_budget = plan.total_cost > plan.budget;
  plan.price_date = estimate.price_date;
  return plan;
}

router.get("/", (req, res) => {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM plans ORDER BY id").all();
  const { price_date } = req.query;
  rows.forEach((p) => enrichPlan(p, price_date));
  res.json(rows);
});

router.get("/:id", (req, res) => {
  const db = getDb();
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "方案不存在" });
  const { price_date } = req.query;
  enrichPlan(row, price_date);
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
  const current = db
    .prepare("SELECT * FROM plans WHERE id = ?")
    .get(req.params.id);
  if (!current) return res.status(404).json({ error: "方案不存在" });

  if (current.status === status) {
    const row = db
      .prepare("SELECT * FROM plans WHERE id = ?")
      .get(req.params.id);
    enrichPlan(row);
    return res.json(row);
  }

  if (!canTransitionStatus(current.status, status)) {
    return res.status(400).json({
      error: `状态流转不合法：无法从「${STATUS_LABELS[current.status] || current.status}」直接变更为「${STATUS_LABELS[status] || status}」`,
      current_status: current.status,
      current_status_label: STATUS_LABELS[current.status] || current.status,
      target_status: status,
      target_status_label: STATUS_LABELS[status] || status,
      allowed_next_statuses: STATUS_TRANSITIONS[current.status] || [],
      allowed_next_labels: (STATUS_TRANSITIONS[current.status] || []).map(
        (s) => ({ value: s, label: STATUS_LABELS[s] || s }),
      ),
    });
  }

  const r = db
    .prepare("UPDATE plans SET status = ? WHERE id = ?")
    .run(status, req.params.id);
  if (!r.changes) return res.status(404).json({ error: "方案不存在" });
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  enrichPlan(row);
  res.json(row);
});

router.put("/:id/recalculate", (req, res) => {
  const { price_date, update_items } = req.body;
  const db = getDb();
  const plan = db
    .prepare("SELECT * FROM plans WHERE id = ?")
    .get(req.params.id);
  if (!plan) return res.status(404).json({ error: "方案不存在" });

  const dateToUse = price_date || new Date().toISOString().split("T")[0];
  enrichPlan(plan, dateToUse);

  if (update_items) {
    const updateItem = db.prepare(`
      UPDATE plan_items SET estimated_cost = ?, estimated_lifespan = ?
      WHERE id = ? AND plan_id = ?
    `);
    const getMat = db.prepare("SELECT lifespan FROM materials WHERE id = ?");
    for (const item of plan.items) {
      const mat = getMat.get(item.material_id);
      updateItem.run(item.estimated_cost, mat.lifespan, item.id, plan.id);
    }
    plan.status = "calculating";
    db.prepare("UPDATE plans SET status = ? WHERE id = ?").run(
      "calculating",
      plan.id,
    );
  }

  res.json({
    plan_id: plan.id,
    plan_name: plan.name,
    price_date: dateToUse,
    total_cost: plan.total_cost,
    budget: plan.budget,
    budget_remaining: plan.budget_remaining,
    over_budget: plan.over_budget,
    min_lifespan: plan.min_lifespan,
    items_updated: !!update_items,
    items: plan.items,
  });
});

router.post("/compare", (req, res) => {
  const { plan_ids, segment_ids, material_options, price_date } = req.body;
  const db = getDb();

  if (plan_ids && plan_ids.length > 0) {
    const plans = [];
    for (const pid of plan_ids) {
      const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(pid);
      if (!plan) continue;
      enrichPlan(plan, price_date);
      plans.push(plan);
    }
    if (plans.length === 0) {
      return res.status(404).json({ error: "未找到有效方案" });
    }
    const comparison = buildComparison(plans, price_date);
    return res.json(comparison);
  }

  if (
    segment_ids &&
    segment_ids.length > 0 &&
    material_options &&
    material_options.length > 0
  ) {
    const segments = [];
    for (const sid of segment_ids) {
      const seg = db
        .prepare("SELECT * FROM road_segments WHERE id = ?")
        .get(sid);
      if (seg) segments.push(seg);
    }
    if (segments.length === 0) {
      return res.status(404).json({ error: "未找到有效道路段" });
    }

    const virtualPlans = [];
    for (let i = 0; i < material_options.length; i++) {
      const matOpt = material_options[i];
      const mat = db
        .prepare("SELECT * FROM materials WHERE id = ?")
        .get(Array.isArray(matOpt) ? matOpt[0] : matOpt);
      if (!mat) continue;

      let totalCost = 0;
      let totalArea = 0;
      const items = [];
      for (const seg of segments) {
        const estimate = calcSegmentCostEstimate(seg, mat, price_date);
        totalArea += estimate.marking_area;
        totalCost += estimate.estimated_cost;
        items.push({
          segment_id: seg.id,
          segment_name: seg.name,
          material_id: mat.id,
          material_name: mat.name,
          marking_area: estimate.marking_area,
          unit_price: estimate.unit_price,
          estimated_cost: estimate.estimated_cost,
          estimated_lifespan: estimate.estimated_lifespan,
        });
      }

      virtualPlans.push({
        id: `virtual-${i}`,
        name: `方案${i + 1}：${mat.name}`,
        material_id: mat.id,
        material_name: mat.name,
        total_cost: Math.round(totalCost * 100) / 100,
        total_area: Math.round(totalArea * 100) / 100,
        min_lifespan: mat.lifespan,
        over_budget: false,
        budget_remaining: 0,
        items,
        is_virtual: true,
        price_date,
      });
    }

    if (virtualPlans.length === 0) {
      return res.status(400).json({ error: "未找到有效材料选项" });
    }

    const comparison = buildComparison(virtualPlans, price_date, segment_ids);
    return res.json(comparison);
  }

  return res.status(400).json({
    error:
      "请传入 plan_ids 数组（对比已有方案），或同时传入 segment_ids 和 material_options 数组（针对路段生成材料比选）",
  });
});

function buildComparison(plans, priceDate, segmentIds) {
  const sortedByCost = [...plans].sort((a, b) => a.total_cost - b.total_cost);
  const sortedByLifespan = [...plans].sort(
    (a, b) => b.min_lifespan - a.min_lifespan,
  );

  let recommended = null;
  let recommendReason = "";

  const budgetPlans = plans.filter((p) => !p.over_budget);
  if (budgetPlans.length > 0) {
    const bestLifespanBudget = [...budgetPlans].sort(
      (a, b) => b.min_lifespan - a.min_lifespan,
    )[0];
    const minCostBudget = [...budgetPlans].sort(
      (a, b) => a.total_cost - b.total_cost,
    )[0];

    if (bestLifespanBudget.min_lifespan > minCostBudget.min_lifespan * 1.3) {
      recommended = bestLifespanBudget;
      recommendReason = "在不超预算的方案中，使用寿命最长，性价比最优";
    } else {
      recommended = minCostBudget;
      recommendReason = "不超预算且造价最低";
    }
  } else {
    recommended = sortedByCost[0];
    recommendReason = "所有方案均超预算，推荐造价最低的方案";
  }

  return {
    price_date: priceDate || null,
    segment_count: segmentIds ? segmentIds.length : null,
    plan_count: plans.length,
    plans: plans.map((p) => ({
      id: p.id,
      name: p.name,
      total_cost: p.total_cost,
      min_lifespan: p.min_lifespan,
      over_budget: p.over_budget,
      budget: p.budget || 0,
      budget_remaining: p.budget_remaining || 0,
      is_virtual: p.is_virtual || false,
      material_name: p.material_name || null,
      item_count: p.items ? p.items.length : 0,
    })),
    ranking_by_cost: sortedByCost.map((p) => ({
      id: p.id,
      name: p.name,
      total_cost: p.total_cost,
    })),
    ranking_by_lifespan: sortedByLifespan.map((p) => ({
      id: p.id,
      name: p.name,
      min_lifespan: p.min_lifespan,
    })),
    recommendation: recommended
      ? {
          id: recommended.id,
          name: recommended.name,
          reason: recommendReason,
          total_cost: recommended.total_cost,
          min_lifespan: recommended.min_lifespan,
          over_budget: recommended.over_budget,
        }
      : null,
  };
}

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

  const estimate = calcSegmentCostEstimate(seg, mat);
  db.prepare(
    `
    INSERT INTO plan_items (plan_id, segment_id, material_id, estimated_cost, estimated_lifespan)
    VALUES (?, ?, ?, ?, ?)
  `,
  ).run(
    req.params.id,
    segment_id,
    material_id,
    estimate.estimated_cost,
    estimate.estimated_lifespan,
  );

  if (plan.status !== "draft") {
    db.prepare("UPDATE plans SET status = 'draft' WHERE id = ?").run(plan.id);
  }

  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(req.params.id);
  enrichPlan(row);
  res.status(201).json(row);
});

router.delete("/:id/items/:itemId", (req, res) => {
  const db = getDb();
  const plan = db
    .prepare("SELECT * FROM plans WHERE id = ?")
    .get(req.params.id);
  if (!plan) return res.status(404).json({ error: "方案不存在" });

  const r = db
    .prepare("DELETE FROM plan_items WHERE id = ? AND plan_id = ?")
    .run(req.params.itemId, req.params.id);
  if (!r.changes) return res.status(404).json({ error: "方案明细不存在" });

  if (plan.status !== "draft") {
    db.prepare("UPDATE plans SET status = 'draft' WHERE id = ?").run(plan.id);
  }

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
  const { price_date } = req.query;
  enrichPlan(plan, price_date);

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
    price_date: plan.price_date,
  });
});

router.get("/:id/material-summary", (req, res) => {
  const db = getDb();
  const plan = db
    .prepare("SELECT * FROM plans WHERE id = ?")
    .get(req.params.id);
  if (!plan) return res.status(404).json({ error: "方案不存在" });

  const { price_date } = req.query;
  const summary = calcPlanMaterialSummary(req.params.id, price_date);

  res.json(summary);
});

router.post("/material-summary", (req, res) => {
  const { plan_ids, price_date, all_approved } = req.body;
  const db = getDb();

  let planIdsToUse = [];

  if (all_approved) {
    const approvedPlans = db
      .prepare("SELECT id FROM plans WHERE status = 'approved' ORDER BY id")
      .all();
    planIdsToUse = approvedPlans.map((p) => p.id);
  } else if (plan_ids && Array.isArray(plan_ids) && plan_ids.length > 0) {
    planIdsToUse = plan_ids;
  } else {
    return res.status(400).json({
      error:
        "请传入 plan_ids 数组（指定方案），或将 all_approved 设为 true（汇总所有已批复方案）",
    });
  }

  const summary = calcMultiPlanMaterialSummary(planIdsToUse, price_date);

  if (summary.plans.length === 0) {
    return res
      .status(404)
      .json({ error: "未找到有效的已批复方案", found_plan_count: 0 });
  }

  res.json(summary);
});

module.exports = router;
