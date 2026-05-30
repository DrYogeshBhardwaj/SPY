require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Add failed_attempts to otp_logs if it doesn't exist
    await client.query(`
      ALTER TABLE otp_logs 
      ADD COLUMN IF NOT EXISTS failed_attempts INT DEFAULT 0;
    `);

    // Create login_logs table
    await client.query(`
      CREATE TABLE IF NOT EXISTS login_logs (
        id SERIAL PRIMARY KEY,
        mobile_number VARCHAR(15) NOT NULL,
        success BOOLEAN NOT NULL,
        reason VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.query('COMMIT');
    console.log("OTP migration successful.");
  } catch (e) {
    await client.query('ROLLBACK');
    console.error("Migration failed", e);
  } finally {
    client.release();
    pool.end();
  }
}

migrate();
