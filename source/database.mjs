import mysql from 'mysql2/promise'
import fs from 'node:fs'
import path from 'node:path'

const schema = fs.readFileSync(path.resolve(import.meta.dirname, 'mariadb.sql'), 'utf8')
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
  let converted = sql
    .replace(/\browid\b/gi, 'id')
    .replace(/json_extract\(data,\s*('[^']+')\)/gi, 'JSON_UNQUOTE(JSON_EXTRACT(data, $1))')
    .replace(/json\('false'\)/gi, 'false')
    .replace(/json_patch\(/gi, 'JSON_MERGE_PATCH(')
    .replace(/INSERT OR IGNORE/gi, 'INSERT IGNORE')
    .replace(/\s+ON CONFLICT\([^)]*\)\s+DO UPDATE SET\s+([\s\S]*?)(?:\s+WHERE\s+[\s\S]*)?(?:\s+RETURNING\s+[^\s]+)?$/i, (_, updates) => {
      const converted = updates.replace(/excluded\.([a-z_][a-z0-9_]*)/gi, 'VALUES($1)')
      return ' ON DUPLICATE KEY UPDATE ' + converted
    })
    .replace(/\s+RETURNING\s+[^\s]+\s*$/i, '')
  if (/\bFROM\s+trials\b/i.test(converted)) converted = converted.replace(/ORDER BY id\b/gi, 'ORDER BY code')
  if (/attempts\s*=\s*attempts\s*\+\s*1/i.test(converted)) {
    const max = /attempts<20/i.test(sql) ? 20 : 12
    converted = converted.replace(/attempts\s*=\s*attempts\s*\+\s*1/gi, `attempts = IF(attempts < ${max}, attempts + 1, attempts)`)
  }
  return converted
}

function statement(sql, values = []) {
  const original = sql
  return {
    sql: mariaSql(sql), values: values.map(normalize),
    bind(...next) { this.values = next.map(normalize); return this },
    async first() {
      await ready
      const [rows] = await pool.execute(this.sql, this.values)
      if (original.includes('RETURNING attempts')) {
        const [limited] = await pool.execute('SELECT attempts FROM web_login_limits WHERE id=?', [this.values[0]])
        return limited[0]?.attempts < (original.includes('attempts<20') ? 20 : 12) ? limited[0] || null : null
      }
      if (original.includes("RETURNING data")) {
        const [record] = await pool.execute("SELECT data FROM panel_records WHERE id='settings'")
        return record[0] || null
      }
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

export const db = {prepare(sql) { return statement(sql)}}
