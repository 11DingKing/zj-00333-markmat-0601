const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const DB_PATH =
  process.env.MARKMAT_DB_PATH || path.join(__dirname, "..", "..", "markmat.db");

if (fs.existsSync(DB_PATH)) {
  fs.unlinkSync(DB_PATH);
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE materials (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL UNIQUE,
    unit_price      REAL    NOT NULL,
    lifespan        REAL    NOT NULL,
    anti_slip       INTEGER NOT NULL DEFAULT 0,
    reflectivity    INTEGER NOT NULL DEFAULT 0,
    stock_quantity  REAL    NOT NULL DEFAULT 0
  );

  CREATE TABLE road_segments (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    name                TEXT    NOT NULL,
    length              REAL    NOT NULL,
    lane_count          INTEGER NOT NULL,
    zebra_crossing_count INTEGER NOT NULL DEFAULT 0,
    road_grade          TEXT    NOT NULL
  );

  CREATE TABLE plans (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    name      TEXT    NOT NULL,
    status    TEXT    NOT NULL DEFAULT 'draft',
    budget    REAL    NOT NULL DEFAULT 0
  );

  CREATE TABLE plan_items (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id         INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    segment_id      INTEGER NOT NULL REFERENCES road_segments(id),
    material_id     INTEGER NOT NULL REFERENCES materials(id),
    estimated_cost  REAL    NOT NULL DEFAULT 0,
    estimated_lifespan REAL NOT NULL DEFAULT 0
  );

  CREATE TABLE material_price_history (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
    old_price   REAL    NOT NULL,
    new_price   REAL    NOT NULL,
    change_date TEXT    NOT NULL,
    reason      TEXT    NOT NULL DEFAULT ''
  );
`);

const insertMaterial = db.prepare(`
  INSERT INTO materials (name, unit_price, lifespan, anti_slip, reflectivity, stock_quantity)
  VALUES (@name, @unit_price, @lifespan, @anti_slip, @reflectivity, @stock_quantity)
`);

const insertSegment = db.prepare(`
  INSERT INTO road_segments (name, length, lane_count, zebra_crossing_count, road_grade)
  VALUES (@name, @length, @lane_count, @zebra_crossing_count, @road_grade)
`);

const insertPlan = db.prepare(`
  INSERT INTO plans (name, status, budget)
  VALUES (@name, @status, @budget)
`);

const insertPlanItem = db.prepare(`
  INSERT INTO plan_items (plan_id, segment_id, material_id, estimated_cost, estimated_lifespan)
  VALUES (@plan_id, @segment_id, @material_id, @estimated_cost, @estimated_lifespan)
`);

const materials = [
  {
    name: "普通标线漆",
    unit_price: 18,
    lifespan: 1.5,
    anti_slip: 3,
    reflectivity: 2,
    stock_quantity: 500,
  },
  {
    name: "热熔标线漆",
    unit_price: 45,
    lifespan: 3,
    anti_slip: 5,
    reflectivity: 6,
    stock_quantity: 200,
  },
  {
    name: "双组份防滑材料",
    unit_price: 120,
    lifespan: 5,
    anti_slip: 9,
    reflectivity: 8,
    stock_quantity: 50,
  },
];

const segments = [
  {
    name: "中山大道（解放路-建设路）",
    length: 2400,
    lane_count: 6,
    zebra_crossing_count: 8,
    road_grade: "城市主干路",
  },
  {
    name: "和平街（人民路-光明路）",
    length: 800,
    lane_count: 4,
    zebra_crossing_count: 3,
    road_grade: "城市次干路",
  },
  {
    name: "学府巷（大学路-湖滨路）",
    length: 450,
    lane_count: 2,
    zebra_crossing_count: 1,
    road_grade: "城市支路",
  },
  {
    name: "滨江路（江桥-东风路）",
    length: 3200,
    lane_count: 6,
    zebra_crossing_count: 10,
    road_grade: "城市主干路",
  },
  {
    name: "花园路（新华路-文化路）",
    length: 1100,
    lane_count: 4,
    zebra_crossing_count: 4,
    road_grade: "城市次干路",
  },
];

for (const m of materials) {
  insertMaterial.run(m);
}

const insertPriceHistory = db.prepare(`
  INSERT INTO material_price_history (material_id, old_price, new_price, change_date, reason)
  VALUES (@material_id, @old_price, @new_price, @change_date, @reason)
`);

const allMaterialsInit = db.prepare("SELECT * FROM materials").all();
const initDate = new Date().toISOString().split("T")[0];
for (const m of allMaterialsInit) {
  insertPriceHistory.run({
    material_id: m.id,
    old_price: 0,
    new_price: m.unit_price,
    change_date: initDate,
    reason: "初始定价",
  });
}

for (const s of segments) {
  insertSegment.run(s);
}

function calcMarkingArea(seg) {
  const laneLineWidth = 0.15;
  const edgeLineWidth = 0.2;
  const zebraArea = 28;
  const laneLineArea = seg.length * (seg.lane_count - 1) * laneLineWidth;
  const edgeLineArea = seg.length * 2 * edgeLineWidth;
  const zebraTotalArea = seg.zebra_crossing_count * zebraArea;
  return Math.round((laneLineArea + edgeLineArea + zebraTotalArea) * 100) / 100;
}

const allSegments = db.prepare("SELECT * FROM road_segments").all();
const allMaterials = db.prepare("SELECT * FROM materials").all();

const plan1Id = insertPlan.run({
  name: "2026年城区主干路标线升级改造（一期）",
  status: "calculating",
  budget: 800000,
}).lastInsertRowid;

for (const seg of [allSegments[0], allSegments[3]]) {
  const mat = allMaterials[1];
  const area = calcMarkingArea(seg);
  const cost = Math.round(area * mat.unit_price * 100) / 100;
  insertPlanItem.run({
    plan_id: plan1Id,
    segment_id: seg.id,
    material_id: mat.id,
    estimated_cost: cost,
    estimated_lifespan: mat.lifespan,
  });
}

const plan2Id = insertPlan.run({
  name: "2026年次干路与支路标线翻新",
  status: "draft",
  budget: 300000,
}).lastInsertRowid;

for (const seg of [allSegments[1], allSegments[2], allSegments[4]]) {
  const mat = allMaterials[0];
  const area = calcMarkingArea(seg);
  const cost = Math.round(area * mat.unit_price * 100) / 100;
  insertPlanItem.run({
    plan_id: plan2Id,
    segment_id: seg.id,
    material_id: mat.id,
    estimated_cost: cost,
    estimated_lifespan: mat.lifespan,
  });
}

db.close();

console.log("数据库初始化完成");
console.log(`  材料种类: ${materials.length}`);
console.log(`  道路段数: ${segments.length}`);
console.log(`  示例方案: 2`);
