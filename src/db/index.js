const Database = require("better-sqlite3");
const path = require("path");

const DB_PATH = path.join(__dirname, "..", "..", "markmat.db");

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
};
