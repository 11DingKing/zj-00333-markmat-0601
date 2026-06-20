const Database = require("better-sqlite3");
const path = require("path");

const DB_PATH =
  process.env.MARKMAT_DB_PATH || path.join(__dirname, "..", "..", "markmat.db");

let _db = null;

function getDb() {
  if (!_db) {
    _db = new Database(DB_PATH);
    _db.pragma("journal_mode = WAL");
    _db.pragma("foreign_keys = ON");
    ensureSchema(_db);
  }
  return _db;
}

function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_price_history (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      old_price   REAL    NOT NULL,
      new_price   REAL    NOT NULL,
      change_date TEXT    NOT NULL,
      reason      TEXT    NOT NULL DEFAULT ''
    );
  `);

  const cols = db
    .prepare("PRAGMA table_info(materials)")
    .all()
    .map((c) => c.name);
  if (!cols.includes("stock_quantity")) {
    db.exec(
      "ALTER TABLE materials ADD COLUMN stock_quantity REAL NOT NULL DEFAULT 0",
    );
  }

  const count = db
    .prepare("SELECT COUNT(*) as cnt FROM material_price_history")
    .get().cnt;
  if (count === 0) {
    const materials = db.prepare("SELECT * FROM materials").all();
    const initDate = new Date().toISOString().split("T")[0];
    const insert = db.prepare(`
      INSERT INTO material_price_history (material_id, old_price, new_price, change_date, reason)
      VALUES (?, 0, ?, ?, '初始定价')
    `);
    for (const m of materials) {
      insert.run(m.id, m.unit_price, initDate);
    }
  }
}

function getMaterialPriceAt(materialId, dateStr) {
  const db = getDb();
  let row = db
    .prepare(
      `
    SELECT new_price FROM material_price_history
    WHERE material_id = ? AND change_date <= ?
    ORDER BY change_date DESC, id DESC
    LIMIT 1
  `,
    )
    .get(materialId, dateStr);

  if (!row) {
    row = db
      .prepare(
        `
      SELECT new_price FROM material_price_history
      WHERE material_id = ?
      ORDER BY change_date ASC, id ASC
      LIMIT 1
    `,
      )
      .get(materialId);
  }
  return row ? row.new_price : null;
}

function getMaterialsPricesAt(dateStr) {
  const db = getDb();
  const materials = db.prepare("SELECT * FROM materials ORDER BY id").all();
  const result = [];
  for (const m of materials) {
    const price = getMaterialPriceAt(m.id, dateStr);
    result.push({
      ...m,
      unit_price: price !== null ? price : m.unit_price,
      price_at_date: dateStr,
    });
  }
  return result;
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

function calcUnitPrice(material, priceDate) {
  if (priceDate) {
    const historicalPrice = getMaterialPriceAt(material.id, priceDate);
    if (historicalPrice !== null) {
      return historicalPrice;
    }
  }
  return material.unit_price;
}

function calcSegmentCostEstimate(segment, material, priceDate) {
  const area = calcMarkingArea(segment);
  const unitPrice = calcUnitPrice(material, priceDate);
  const estimatedCost = Math.round(area * unitPrice * 100) / 100;
  return {
    marking_area: area,
    unit_price: unitPrice,
    estimated_cost: estimatedCost,
    estimated_lifespan: material.lifespan,
    anti_slip: material.anti_slip,
    reflectivity: material.reflectivity,
    price_date: priceDate || null,
  };
}

function calcPlanCostEstimate(planId, priceDate) {
  const db = getDb();
  const items = db
    .prepare(
      `
    SELECT pi.*, rs.name AS segment_name, rs.length, rs.lane_count,
           rs.zebra_crossing_count, rs.road_grade,
           m.name AS material_name, m.unit_price AS current_unit_price,
           m.anti_slip, m.reflectivity, m.lifespan
    FROM plan_items pi
    JOIN road_segments rs ON rs.id = pi.segment_id
    JOIN materials m ON m.id = pi.material_id
    WHERE pi.plan_id = ?
    ORDER BY pi.id
  `,
    )
    .all(planId);

  let totalCost = 0;
  let minLifespan = Infinity;

  for (const item of items) {
    const material = {
      id: item.material_id,
      unit_price: item.current_unit_price,
      lifespan: item.lifespan,
      anti_slip: item.anti_slip,
      reflectivity: item.reflectivity,
    };
    const estimate = calcSegmentCostEstimate(item, material, priceDate);
    item.marking_area = estimate.marking_area;
    item.unit_price = estimate.unit_price;
    item.estimated_cost = estimate.estimated_cost;
    item.price_date = estimate.price_date;
    totalCost += estimate.estimated_cost;
    if (item.estimated_lifespan < minLifespan) {
      minLifespan = item.estimated_lifespan;
    }
  }

  return {
    items,
    total_cost: Math.round(totalCost * 100) / 100,
    min_lifespan: minLifespan === Infinity ? 0 : minLifespan,
    price_date: priceDate || null,
  };
}

function calcPlanMaterialSummary(planId, priceDate) {
  const db = getDb();
  const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(planId);
  if (!plan) return null;

  const estimate = calcPlanCostEstimate(planId, priceDate);
  const materialMap = new Map();

  const allMaterials = db.prepare("SELECT * FROM materials ORDER BY id").all();
  const stockMap = new Map();
  for (const m of allMaterials) {
    stockMap.set(m.id, m.stock_quantity || 0);
  }

  for (const item of estimate.items) {
    const matId = item.material_id;
    if (!materialMap.has(matId)) {
      materialMap.set(matId, {
        material_id: matId,
        material_name: item.material_name,
        unit_price: item.unit_price,
        total_marking_area: 0,
        plan_count: 0,
        plans: [],
      });
    }
    const matSummary = materialMap.get(matId);
    matSummary.total_marking_area += item.marking_area;
    matSummary.plan_count = 1;
    matSummary.plans.push({
      plan_id: planId,
      plan_name: plan.name,
      segment_id: item.segment_id,
      segment_name: item.segment_name,
      marking_area: item.marking_area,
      estimated_cost: item.estimated_cost,
    });
  }

  const materials = [];
  let totalCost = 0;
  let totalArea = 0;

  for (const matSummary of materialMap.values()) {
    matSummary.total_marking_area =
      Math.round(matSummary.total_marking_area * 100) / 100;
    matSummary.purchase_quantity = matSummary.total_marking_area;
    matSummary.estimated_cost =
      Math.round(matSummary.purchase_quantity * matSummary.unit_price * 100) /
      100;

    const stock = stockMap.get(matSummary.material_id) || 0;
    matSummary.stock_quantity = stock;
    matSummary.stock_shortage = Math.max(
      0,
      matSummary.purchase_quantity - stock,
    );
    matSummary.stock_sufficient = stock >= matSummary.purchase_quantity;

    totalCost += matSummary.estimated_cost;
    totalArea += matSummary.total_marking_area;
    materials.push(matSummary);
  }

  materials.sort((a, b) => {
    if (a.stock_sufficient && !b.stock_sufficient) return 1;
    if (!a.stock_sufficient && b.stock_sufficient) return -1;
    return a.material_id - b.material_id;
  });

  const shortageMaterials = materials.filter((m) => !m.stock_sufficient);
  const shortageAmount = shortageMaterials.reduce(
    (sum, m) => sum + m.stock_shortage * m.unit_price,
    0,
  );

  return {
    plan_id: planId,
    plan_name: plan.name,
    plan_status: plan.status,
    price_date: priceDate || null,
    materials,
    total_materials: materials.length,
    total_marking_area: Math.round(totalArea * 100) / 100,
    total_estimated_cost: Math.round(totalCost * 100) / 100,
    shortage_materials_count: shortageMaterials.length,
    shortage_estimated_cost: Math.round(shortageAmount * 100) / 100,
  };
}

function calcMultiPlanMaterialSummary(planIds, priceDate) {
  const db = getDb();
  const materialMap = new Map();
  const planInfoList = [];

  for (const planId of planIds) {
    const plan = db.prepare("SELECT * FROM plans WHERE id = ?").get(planId);
    if (!plan) continue;
    if (plan.status !== "approved") continue;

    planInfoList.push({
      id: plan.id,
      name: plan.name,
      status: plan.status,
    });

    const estimate = calcPlanCostEstimate(planId, priceDate);

    for (const item of estimate.items) {
      const matId = item.material_id;
      if (!materialMap.has(matId)) {
        materialMap.set(matId, {
          material_id: matId,
          material_name: item.material_name,
          unit_price: item.unit_price,
          total_marking_area: 0,
          plan_count: 0,
          plans: {},
        });
      }
      const matSummary = materialMap.get(matId);
      matSummary.total_marking_area += item.marking_area;

      if (!matSummary.plans[planId]) {
        matSummary.plans[planId] = {
          plan_id: planId,
          plan_name: plan.name,
          marking_area: 0,
          segments: [],
        };
        matSummary.plan_count++;
      }
      matSummary.plans[planId].marking_area += item.marking_area;
      matSummary.plans[planId].segments.push({
        segment_id: item.segment_id,
        segment_name: item.segment_name,
        marking_area: item.marking_area,
        estimated_cost: item.estimated_cost,
      });
    }
  }

  const materials = [];
  let totalCost = 0;
  let totalArea = 0;

  const allMaterials = db.prepare("SELECT * FROM materials ORDER BY id").all();
  const stockMap = new Map();
  for (const m of allMaterials) {
    stockMap.set(m.id, m.stock_quantity || 0);
  }

  for (const matSummary of materialMap.values()) {
    matSummary.total_marking_area =
      Math.round(matSummary.total_marking_area * 100) / 100;
    matSummary.purchase_quantity = matSummary.total_marking_area;
    matSummary.estimated_cost =
      Math.round(matSummary.purchase_quantity * matSummary.unit_price * 100) /
      100;

    const stock = stockMap.get(matSummary.material_id) || 0;
    matSummary.stock_quantity = stock;
    matSummary.stock_shortage = Math.max(
      0,
      matSummary.purchase_quantity - stock,
    );
    matSummary.stock_sufficient = stock >= matSummary.purchase_quantity;

    for (const planId of Object.keys(matSummary.plans)) {
      matSummary.plans[planId].marking_area =
        Math.round(matSummary.plans[planId].marking_area * 100) / 100;
    }

    matSummary.plans = Object.values(matSummary.plans);

    totalCost += matSummary.estimated_cost;
    totalArea += matSummary.total_marking_area;
    materials.push(matSummary);
  }

  materials.sort((a, b) => {
    if (a.stock_sufficient && !b.stock_sufficient) return 1;
    if (!a.stock_sufficient && b.stock_sufficient) return -1;
    return a.material_id - b.material_id;
  });

  const shortageMaterials = materials.filter((m) => !m.stock_sufficient);
  const shortageAmount = shortageMaterials.reduce(
    (sum, m) => sum + m.stock_shortage * m.unit_price,
    0,
  );

  return {
    plan_ids: planInfoList.map((p) => p.id),
    plans: planInfoList,
    price_date: priceDate || null,
    materials,
    total_materials: materials.length,
    total_marking_area: Math.round(totalArea * 100) / 100,
    total_estimated_cost: Math.round(totalCost * 100) / 100,
    shortage_materials_count: shortageMaterials.length,
    shortage_estimated_cost: Math.round(shortageAmount * 100) / 100,
  };
}

module.exports = {
  getDb,
  closeDb,
  DB_PATH,
  getMaterialPriceAt,
  getMaterialsPricesAt,
  calcMarkingArea,
  calcUnitPrice,
  calcSegmentCostEstimate,
  calcPlanCostEstimate,
  calcPlanMaterialSummary,
  calcMultiPlanMaterialSummary,
};
