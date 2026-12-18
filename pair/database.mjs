import mysql from 'mysql2/promise'
import fs from 'node:fs'
import path from 'node:path'

const schema = fs.readFileSync(path.resolve(import.meta.dirname, 'schema/mariadb.sql'), 'utf8')
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'db',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'symfony',
  password: process.env.DB_PASSWORD || 'symfony',
  database: process.env.DB_NAME || 'imperium_tvhd',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 10),
  multipleStatements: true,
  charset: 'utf8mb4'
})

let ready
async function initialize() {
  let lastError
  for (let attempt = 1; attempt <= 30; attempt++) {
    try {
      await pool.query(schema)
      return
    } catch (error) {
      lastError = error
      await new Promise(resolve => setTimeout(resolve, Math.min(attempt * 1000, 5000)))
    }
  }
  throw lastError
}
ready = initialize()

function normalize(value) {
  return value === undefined ? null : typeof value === 'boolean' ? Number(value) : value
}

function mariaSql(sql) {
  return sql
    .replace(/\browid\b/gi, 'id')
    .replace(/INSERT OR REPLACE/gi, 'REPLACE')
    .replace(/\s+ON CONFLICT\([^)]*\)\s+DO UPDATE SET\s+([\s\S]*?)(?:\s+WHERE\s+[\s\S]*)?$/i, (_, updates) => {
      const converted = updates.replace(/excluded\.([a-z_][a-z0-9_]*)/gi, 'VALUES($1)')
      return ' ON DUPLICATE KEY UPDATE ' + converted
    })
    .replace(/\s+ON CONFLICT\([^)]*\)\s+DO NOTHING\s*$/i, '')
}

function statement(sql) {
  const original = sql
  return {
    sql: mariaSql(sql), values: [],
    bind(...next) { this.values = next.map(normalize); return this },
    async first() {
      await ready
      const [rows] = await pool.execute(this.sql, this.values)
      return rows[0] || null
    },
    async all() {
      await ready
      const [rows] = await pool.execute(this.sql, this.values)
      return {results: rows}
    },
    async run() {
      await ready
      const [result] = await pool.execute(this.sql, this.values)
      return {meta: {changes: Number(result.affectedRows || 0), last_row_id: Number(result.insertId || 0)}}
    }
  }
}

export const db = {prepare(sql) { return statement(sql) }}
