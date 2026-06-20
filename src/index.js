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
  calcSegmentCostEstimate,
  calcPlanCostEstimate,
} = require("./db");
const materialsRouter = require("./routes/materials");
const segmentsRouter = require("./routes/segments");
const plansRouter = require("./routes/plans");

function createApp() {
  const app = express();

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

    const segments = db
      .prepare("SELECT * FROM road_segments ORDER BY id")
      .all();
    const plans = db.prepare("SELECT * FROM plans ORDER BY id").all();

    for (const seg of segments) {
      seg.marking_area = calcMarkingArea(seg);

      seg.cost_estimates = materials.map((m) => {
        const estimate = calcSegmentCostEstimate(seg, m, price_date);
        return {
          material_id: m.id,
          material_name: m.name,
          ...estimate,
        };
      });
    }

    for (const plan of plans) {
      const estimate = calcPlanCostEstimate(plan.id, price_date);
      plan.total_cost = estimate.total_cost;
      plan.min_lifespan = estimate.min_lifespan;
      plan.budget_remaining =
        Math.round((plan.budget - plan.total_cost) * 100) / 100;
      plan.over_budget = plan.total_cost > plan.budget;
      plan.item_count = estimate.items.length;
      plan.price_date = estimate.price_date;
    }

    res.json({ materials, segments, plans, price_date: price_date || null });
  });

  app.use((err, _req, res, _next) => {
    console.error(err.stack);
    res.status(500).json({ error: "服务内部错误" });
  });

  return app;
}

function startServer(port) {
  const app = createApp();
  const PORT = port || process.env.PORT || 3000;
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

  return { app, server };
}

if (require.main === module) {
  startServer();
}

module.exports = { createApp, startServer };
