const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const { getDb, closeDb, DB_PATH } = require("./db");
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
  const materials = db.prepare("SELECT * FROM materials ORDER BY id").all();
  const segments = db.prepare("SELECT * FROM road_segments ORDER BY id").all();
  const plans = db.prepare("SELECT * FROM plans ORDER BY id").all();

  for (const seg of segments) {
    const laneLineWidth = 0.15;
    const edgeLineWidth = 0.2;
    const zebraArea = 28;
    const area =
      seg.length * (seg.lane_count - 1) * laneLineWidth +
      seg.length * 2 * edgeLineWidth +
      seg.zebra_crossing_count * zebraArea;
    seg.marking_area = Math.round(area * 100) / 100;

    seg.cost_estimates = materials.map((m) => ({
      material_id: m.id,
      material_name: m.name,
      unit_price: m.unit_price,
      estimated_cost: Math.round(seg.marking_area * m.unit_price * 100) / 100,
      estimated_lifespan: m.lifespan,
      anti_slip: m.anti_slip,
      reflectivity: m.reflectivity,
    }));
  }

  res.json({ materials, segments, plans });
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
