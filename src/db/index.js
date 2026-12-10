import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TABLES, createTableSql, indexSqls, noDeleteTriggerSql, columnDdl } from './schema.js';
import { nowIso } from '../utils.js';

function normParams(params) {
  return (params || []).map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof Date) return v.toISOString().replace(/\.\d{3}Z$/, 'Z');
    return v;
  });
}
const plain = (row) => (row ? { ...row } : row);

/** Shared query helpers mixed into both the database and transaction handles. */
const helpers = {
  async insert(table, obj) {
    const cols = Object.keys(obj);
    await this.run(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((k) => obj[k]));
    return obj;
  },
  async insertIgnore(table, obj) {
    const cols = Object.keys(obj);
    const verb = this.dialect === 'mysql' ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
    return this.run(`${verb} INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((k) => obj[k]));
  },
  async scalar(sql, params) {
    const row = await this.get(sql, params);
    if (!row) return null;
    const v = Object.values(row)[0];
    return v === null || v === undefined ? null : v;
  },
};

class AsyncMutex {
  constructor() { this.tail = Promise.resolve(); }
  lock() {
    let release;
    const next = new Promise((r) => { release = r; });
    const prev = this.tail;
    this.tail = prev.then(() => next);
    return prev.then(() => release);
  }
}

// ---------------------------------------------------------------------------
// SQLite (node:sqlite) — local development, tests, single-office installs
// ---------------------------------------------------------------------------
class SqliteDatabase {
  constructor(file) {
    this.dialect = 'sqlite';
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.conn = new DatabaseSync(file);
    this.conn.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.mutex = new AsyncMutex();
    this.stmts = new Map();
    const exec = {
      dialect: 'sqlite',
      all: async (sql, params) => this._stmt(sql).all(...normParams(params)).map(plain),
      get: async (sql, params) => plain(this._stmt(sql).get(...normParams(params))),
      run: async (sql, params) => { const r = this._stmt(sql).run(...normParams(params)); return { changes: Number(r.changes) }; },
    };
    this.txHandle = Object.assign(Object.create(helpers), exec);
  }
  _stmt(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.conn.prepare(sql); this.stmts.set(sql, s); if (this.stmts.size > 500) this.stmts.delete(this.stmts.keys().next().value); }
    return s;
  }
  async _locked(fn) { const release = await this.mutex.lock(); try { return await fn(); } finally { release(); } }
  all(sql, params) { return this._locked(() => this.txHandle.all(sql, params)); }
  get(sql, params) { return this._locked(() => this.txHandle.get(sql, params)); }
  run(sql, params) { return this._locked(() => this.txHandle.run(sql, params)); }
  async tx(fn) {
    return this._locked(async () => {
      this.conn.exec('BEGIN IMMEDIATE');
      try {
        const out = await fn(this.txHandle);
        this.conn.exec('COMMIT');
        return out;
      } catch (err) {
        try { this.conn.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw err;
      }
    });
  }
  async execDdl(sql) { return this._locked(async () => this.conn.exec(sql)); }
  /** Single process with SQLite: the lock is always available. */
  async withLock(_name, _waitSeconds, fn) { return fn(); }
  async columnsOf(table) { return (await this.all(`PRAGMA table_info(${table})`)).map((r) => r.name); }
  async indexExists() { return false; } // CREATE INDEX IF NOT EXISTS handles it
  async backup(destFile) {
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    if (fs.existsSync(destFile)) fs.unlinkSync(destFile);
    await this._locked(async () => this.conn.exec(`VACUUM INTO '${destFile.replace(/'/g, "''")}'`));
    const check = new DatabaseSync(destFile, { readOnly: true });
    try {
      const integrity = check.prepare('PRAGMA integrity_check').get();
      const facts = check.prepare('SELECT COUNT(1) AS n FROM financial_facts').get();
      return { file: destFile, integrity: Object.values(integrity)[0], financial_facts: Number(facts.n) };
    } finally { check.close(); }
  }
  async close() { this.conn.close(); }
}
Object.setPrototypeOf(SqliteDatabase.prototype, helpers);

// ---------------------------------------------------------------------------
// MySQL / MariaDB (mysql2) — Hostinger production
// ---------------------------------------------------------------------------
class MysqlDatabase {
  constructor(pool) {
    this.dialect = 'mysql';
    this.pool = pool;
  }
  static async open(cfg) {
    const mysql = (await import('mysql2/promise')).default;
    const base = {
      waitForConnections: true,
      connectionLimit: cfg.connectionLimit || 8,
      decimalNumbers: true,
      supportBigNumbers: true,
      bigNumberStrings: false,
      dateStrings: true,
      timezone: 'Z',
      charset: 'utf8mb4',
    };
    // Node may resolve "localhost" to IPv6 (::1), which shared-hosting MySQL users are often not granted.
    const v4 = (h) => (h === 'localhost' ? '127.0.0.1' : h);
    let uri = cfg.uri;
    if (uri) { const u = new URL(uri); u.hostname = v4(u.hostname); uri = u.toString(); }
    const pool = uri ? mysql.createPool({ uri, ...base }) : mysql.createPool({
      host: v4(cfg.host), port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database, ...base,
    });
    pool.pool.on('connection', (conn) => {
      conn.query("SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
      conn.query("SET SESSION time_zone = '+00:00'");
    });
    await pool.query('SELECT 1');
    return new MysqlDatabase(pool);
  }
  _handle(q) {
    const h = Object.create(helpers);
    h.dialect = 'mysql';
    h.all = async (sql, params) => { const [rows] = await q.query(sql, normParams(params)); return rows.map(plain); };
    h.get = async (sql, params) => { const [rows] = await q.query(sql, normParams(params)); return plain(rows[0]); };
    h.run = async (sql, params) => { const [r] = await q.query(sql, normParams(params)); return { changes: r.affectedRows }; };
    return h;
  }
  all(sql, params) { return this._handle(this.pool).all(sql, params); }
  get(sql, params) { return this._handle(this.pool).get(sql, params); }
  run(sql, params) { return this._handle(this.pool).run(sql, params); }
  async tx(fn) {
    for (let attempt = 1; ; attempt++) {
      const conn = await this.pool.getConnection();
      try {
        await conn.beginTransaction();
        const out = await fn(this._handle(conn));
        await conn.commit();
        return out;
      } catch (err) {
        try { await conn.rollback(); } catch { /* ignore */ }
        if ((err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT') && attempt < 3) continue;
        throw err;
      } finally {
        conn.release();
      }
    }
  }
  async execDdl(sql) {
    try {
      await this.pool.query(sql);
    } catch (err) {
      // Another app process may have created the same object a moment earlier.
      if (['ER_DUP_KEYNAME', 'ER_TABLE_EXISTS_ERROR', 'ER_DUP_FIELDNAME', 'ER_TRG_ALREADY_EXISTS'].includes(err.code)) return;
      throw err;
    }
  }
  /**
   * Cross-process mutual exclusion (Hostinger may run several app processes).
   * Returns { skipped: true } when the lock is held elsewhere and waitSeconds elapses.
   */
  async withLock(name, waitSeconds, fn) {
    const conn = await this.pool.getConnection();
    try {
      const [[row]] = await conn.query('SELECT GET_LOCK(?, ?) AS l', [`wgmis_${name}`, waitSeconds]);
      if (Number(row.l) !== 1) return { skipped: true };
      try { return await fn(); } finally { await conn.query('SELECT RELEASE_LOCK(?)', [`wgmis_${name}`]).catch(() => {}); }
    } finally {
      conn.release();
    }
  }
  async columnsOf(table) {
    const rows = await this.all('SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.map((r) => r.name);
  }
  async indexExists(table, name) {
    const r = await this.get('SELECT 1 AS x FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1', [table, name]);
    return Boolean(r);
  }
  /** Logical JSON backup (Hostinger also keeps daily MySQL backups). */
  async backup(destFile) {
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    const dump = { format: 'wowgoa-mis-json-v1', created_at_utc: nowIso(), tables: {} };
    for (const t of TABLES) dump.tables[t.name] = await this.all(`SELECT * FROM ${t.name}`);
    fs.writeFileSync(destFile, JSON.stringify(dump));
    const back = JSON.parse(fs.readFileSync(destFile, 'utf8'));
    return { file: destFile, integrity: 'ok', financial_facts: back.tables.financial_facts.length };
  }
  async close() { await this.pool.end(); }
}

Object.setPrototypeOf(MysqlDatabase.prototype, helpers);

// ---------------------------------------------------------------------------
export async function openDatabase(cfg) {
  if (cfg.dbDriver === 'mysql') return MysqlDatabase.open(cfg.mysql);
  return new SqliteDatabase(cfg.sqlitePath);
}

/** Idempotent schema migration: create missing tables/indexes/columns; best-effort delete-guard triggers. */
export async function migrate(db, log = () => {}) {
  for (const table of TABLES) await db.execDdl(createTableSql(table, db.dialect));
  for (const table of TABLES) {
    const existing = new Set(await db.columnsOf(table.name));
    for (const col of table.columns) {
      if (existing.has(col.name)) continue;
      const def = columnDdl({ ...col, pk: false, unique: false, notNull: col.default !== undefined && col.notNull }, db.dialect);
      await db.execDdl(`ALTER TABLE ${table.name} ADD COLUMN ${def}`);
      log(`added column ${table.name}.${col.name}`);
    }
    for (const idx of indexSqls(table, db.dialect)) {
      if (await db.indexExists(table.name, idx.name)) continue;
      await db.execDdl(idx.sql);
    }
    const trg = noDeleteTriggerSql(table, db.dialect);
    if (trg) {
      try {
        if (db.dialect === 'mysql') {
          const exists = await db.get('SELECT 1 AS x FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME = ?', [trg.name]);
          if (!exists) await db.execDdl(trg.sql);
        } else {
          await db.execDdl(trg.sql);
        }
      } catch (err) {
        log(`warning: could not create trigger ${trg.name} (${err.code || err.message}); application layer still forbids deletes`);
      }
    }
  }
}
