require('dotenv').config();
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

const dataPath = path.join(__dirname, '../spy_seed_data.json');
const seedData = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));

async function importData() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // First, let's create a single generic location for simplicity if pincodes are missing in seed data.
    // The seed data has 'location' strings like 'Delhi', 'Khurja'. We'll map them to dummy pincodes.
    const locationMap = {};
    let pinCounter = 100000;
    
    console.log("Importing locations...");
    for (const record of seedData) {
      if (!locationMap[record.location]) {
        const pin = (pinCounter++).toString();
        locationMap[record.location] = pin;
        await client.query(
          `INSERT INTO locations (pincode, district) VALUES ($1, $2) ON CONFLICT (pincode) DO NOTHING`,
          [pin, record.location]
        );
      }
    }

    console.log("Importing users & content...");
    for (let i = 0; i < seedData.length; i++) {
      const record = seedData[i];
      const pin = locationMap[record.location];
      
      // Create a dummy user for each record to maintain separation
      const mobile = `99999${String(i).padStart(5, '0')}`;
      
      const userRes = await client.query(
        `INSERT INTO users (mobile_number, pincode, masked_phone) VALUES ($1, $2, $3) RETURNING id`,
        [mobile, pin, record.masked_phone || 'XXXX0000']
      );
      const userId = userRes.rows[0].id;
      
      // Determine content text
      const contentText = record.languages && record.languages.hi ? record.languages.hi.question : "N/A";
      const spyReply = record.languages && record.languages.hi ? record.languages.hi.spy_reply : null;
      
      if (record.type === 'update') {
        // Need a random question ID to link this update to. We'll just insert it.
        // Wait, the prompt says "Each Update references: question_id".
        // Let's create a dummy question for it to reference.
        const qRes = await client.query(
          `INSERT INTO questions (user_id, category_id, content, location, relates_count, spy_reply, is_seed) 
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [userId, record.category, 'Original question before update', record.location, 0, null, true]
        );
        
        await client.query(
          `INSERT INTO updates (user_id, question_id, category_id, content, location, relates_count, spy_reply, is_seed) 
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [userId, qRes.rows[0].id, record.category, contentText, record.location, record.relates || 0, spyReply, true]
        );
      } else {
        await client.query(
          `INSERT INTO questions (user_id, category_id, content, location, relates_count, spy_reply, is_seed) 
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [userId, record.category, contentText, record.location, record.relates || 0, spyReply, true]
        );
      }
    }
    
    await client.query('COMMIT');
    console.log(`Successfully imported ${seedData.length} records!`);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error("Migration failed:", e);
  } finally {
    client.release();
    pool.end();
  }
}

importData();
