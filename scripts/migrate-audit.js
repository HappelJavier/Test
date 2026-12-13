require('dotenv').config();
const { Pool } = require('pg');
const fs = require('node:fs/promises');
const path = require('node:path');
async function main() {
    if (!process.env.DATABASE_URL) throw Object.assign(new Error(), { code: 'DATABASE_URL_MISSING' });
    const pool = new Pool({ connectionString: process.env.DATABASE_URL,
        ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000, query_timeout: 10000 });
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        const sql = await fs.readFile(path.join(__dirname, '../migrations/' + (process.argv[2] || '001_suspicious_answers.sql')), 'utf8');
        await client.query(sql);
        await client.query('COMMIT');
        const result = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'suspicious_answers'");
        console.log(`Migration applied; audit table verified (${result.rows.length} columns).`);
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        if (client) client.release();
        await pool.end();
    }
}
main().catch(error => { console.error('Migration failed:', error.code || error.name); process.exitCode = 1; });
