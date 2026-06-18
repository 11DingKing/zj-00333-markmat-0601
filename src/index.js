const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const {
  getDb,
  closeDb,
  DB_PATH,
  getMaterialsPricesAt,
  getMaterialPriceAt,
  calcMarkingArea,
} = require("./db");
const materialsRouter = require("./routes/materials");
const segmentsRouter = require("./routes/segments");
const plansRouter = require("./routes/plans");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

if (!fs.existsSync(DB_PATH)) {
  console.log("数据库不存在，正在初始化...");
  require("./db/init");
}

app.use("/api/materials", materialsRouter);
app.use("/api/segments", segmentsRouter);
app.use("/api/plans", plansRouter);

app.get("/api/overview", (req, res) => {
  const db = getDb();
  const { price_date } = req.query;

  let materials;
  if (price_date) {
    materials = getMaterialsPricesAt(price_date);
  } else {
    materials = db.prepare("SELECT * FROM materials ORDER BY id").all();
  }

  const segments = db.prepare("SELECT * FROM road_segments ORDER BY id").all();
  const plans = db.prepare("SELECT * FROM plans ORDER BY id").all();

  for (const seg of segments) {
    seg.marking_area = calcMarkingArea(seg);

    seg.cost_estimates = materials.map((m) => ({
      material_id: m.id,
      material_name: m.name,
      unit_price: m.unit_price,
      estimated_cost: Math.round(seg.marking_area * m.unit_price * 100) / 100,
      estimated_lifespan: m.lifespan,
      anti_slip: m.anti_slip,
      reflectivity: m.reflectivity,
      price_date: price_date || null,
    }));
  }

  for (const plan of plans) {
    const items = db
      .prepare(
        `
      SELECT pi.*, m.name AS material_name
      FROM plan_items pi
      JOIN materials m ON m.id = pi.material_id
      WHERE pi.plan_id = ?
      ORDER BY pi.id
    `,
      )
      .all(plan.id);

    let totalCost = 0;
    let minLifespan = Infinity;
    for (const item of items) {
      const seg = db
        .prepare("SELECT * FROM road_segments WHERE id = ?")
        .get(item.segment_id);
      const area = calcMarkingArea(seg);

      let unitPrice = item.estimated_cost / area;
      if (price_date) {
        const hp = getMaterialPriceAt(item.material_id, price_date);
        if (hp !== null) unitPrice = hp;
      }
      totalCost += Math.round(area * unitPrice * 100) / 100;
      if (item.estimated_lifespan < minLifespan)
        minLifespan = item.estimated_lifespan;
    }

    plan.total_cost = Math.round(totalCost * 100) / 100;
    plan.min_lifespan = minLifespan === Infinity ? 0 : minLifespan;
    plan.budget_remaining =
      Math.round((plan.budget - plan.total_cost) * 100) / 100;
    plan.over_budget = plan.total_cost > plan.budget;
    plan.item_count = items.length;
    plan.price_date = price_date || null;
  }

  res.json({ materials, segments, plans, price_date: price_date || null });
});

app.use((err, _req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({ error: "服务内部错误" });
});

const server = app.listen(PORT, () => {
  console.log(`道路标线材料选型测算服务已启动`);
  console.log(`  地址: http://localhost:${PORT}`);
  console.log(`  总览: http://localhost:${PORT}/api/overview`);
  console.log(`  材料: http://localhost:${PORT}/api/materials`);
  console.log(`  道路: http://localhost:${PORT}/api/segments`);
  console.log(`  方案: http://localhost:${PORT}/api/plans`);
});

process.on("SIGINT", () => {
  server.close();
  closeDb();
  process.exit(0);
});
