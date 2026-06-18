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

module.exports = {
  getDb,
  closeDb,
  DB_PATH,
  getMaterialPriceAt,
  getMaterialsPricesAt,
  calcMarkingArea,
};
