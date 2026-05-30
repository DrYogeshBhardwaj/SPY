require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public')); // We'll serve frontend from here

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const JWT_SECRET = process.env.JWT_SECRET || 'secret';

// Auth Middleware
const auth = (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Access denied' });
  try {
    const verified = jwt.verify(token, JWT_SECRET);
    req.user = verified;
    next();
  } catch (err) {
    res.status(400).json({ error: 'Invalid token' });
  }
};

// ==========================================
// AUTHENTICATION
// ==========================================

// Send OTP
app.post('/api/auth/send-otp', async (req, res) => {
  const { mobile_number } = req.body;
  if (!mobile_number || mobile_number.length < 10) return res.status(400).json({ error: 'Valid mobile number required' });
  
  try {
    // Basic Rate Limit: Max 5 OTP requests in 15 minutes
    const rateLimitRes = await pool.query(
      `SELECT COUNT(*) FROM otp_logs WHERE mobile_number = $1 AND created_at > NOW() - INTERVAL '15 minutes'`,
      [mobile_number]
    );
    if (parseInt(rateLimitRes.rows[0].count) >= 5) {
      return res.status(429).json({ error: 'Rate limit exceeded. Try again in 15 minutes.' });
    }

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    
    // Send via 2Factor if API key exists
    if (process.env.TWOFACTOR_API_KEY) {
      const url = `https://2factor.in/API/V1/${process.env.TWOFACTOR_API_KEY}/SMS/${mobile_number}/${otp}`;
      const smsRes = await fetch(url);
      const smsData = await smsRes.json();
      if (smsData.Status !== 'Success') {
        console.error('2Factor SMS Failed:', smsData);
        return res.status(500).json({ error: 'Failed to send SMS' });
      }
    } else {
      console.log(`[DEV MODE SMS] OTP for ${mobile_number} is ${otp}`);
    }
    
    await pool.query(
      `INSERT INTO otp_logs (mobile_number, otp, expires_at) VALUES ($1, $2, NOW() + INTERVAL '5 minutes')`,
      [mobile_number, otp]
    );
    res.json({ message: 'OTP sent successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Verify OTP & Login
app.post('/api/auth/verify-otp', async (req, res) => {
  const { mobile_number, otp } = req.body;
  try {
    // Find active OTP
    const otpRes = await pool.query(
      `SELECT * FROM otp_logs WHERE mobile_number = $1 AND used = false AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`,
      [mobile_number]
    );
    
    if (otpRes.rows.length === 0) {
      await pool.query(`INSERT INTO login_logs (mobile_number, success, reason) VALUES ($1, false, 'Expired or missing OTP')`, [mobile_number]);
      return res.status(400).json({ error: 'No active OTP found or expired' });
    }
    
    const activeOtp = otpRes.rows[0];
    
    // Check Max Attempts
    if (activeOtp.failed_attempts >= 5) {
      await pool.query(`UPDATE otp_logs SET used = true WHERE id = $1`, [activeOtp.id]);
      await pool.query(`INSERT INTO login_logs (mobile_number, success, reason) VALUES ($1, false, 'Max attempts exceeded')`, [mobile_number]);
      return res.status(400).json({ error: 'Maximum attempts exceeded. Request a new OTP.' });
    }

    // Check if OTP matches
    if (activeOtp.otp !== otp) {
      await pool.query(`UPDATE otp_logs SET failed_attempts = failed_attempts + 1 WHERE id = $1`, [activeOtp.id]);
      await pool.query(`INSERT INTO login_logs (mobile_number, success, reason) VALUES ($1, false, 'Wrong OTP')`, [mobile_number]);
      return res.status(400).json({ error: 'Invalid OTP' });
    }
    
    // OTP is valid
    await pool.query(`UPDATE otp_logs SET used = true WHERE id = $1`, [activeOtp.id]);
    await pool.query(`INSERT INTO login_logs (mobile_number, success, reason) VALUES ($1, true, 'OTP Verified')`, [mobile_number]);
    
    // Check if user exists
    let userRes = await pool.query(`SELECT * FROM users WHERE mobile_number = $1`, [mobile_number]);
    let user = userRes.rows[0];
    let isNewUser = false;
    
    if (!user) {
      const masked_phone = 'XXXX' + mobile_number.slice(-4);
      userRes = await pool.query(
        `INSERT INTO users (mobile_number, masked_phone) VALUES ($1, $2) RETURNING *`,
        [mobile_number, masked_phone]
      );
      user = userRes.rows[0];
      isNewUser = true;
    }
    
    const token = jwt.sign({ id: user.id, mobile: user.mobile_number }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, isNewUser, user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Complete Profile
app.post('/api/auth/complete-profile', auth, async (req, res) => {
  const { pincode, name } = req.body;
  try {
    // Ensure pincode exists in locations
    await pool.query(
      `INSERT INTO locations (pincode, district) VALUES ($1, $2) ON CONFLICT (pincode) DO NOTHING`,
      [pincode, 'Unknown District']
    );
    
    await pool.query(
      `UPDATE users SET pincode = $1, name = $2 WHERE id = $3`,
      [pincode, name, req.user.id]
    );
    res.json({ message: 'Profile updated successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ==========================================
// FEED & CONTENT
// ==========================================

// Get Unified Feed
app.get('/api/feed', auth, async (req, res) => {
  const { geo, cat, content_type } = req.query; // geo: local/state/country, cat: MAN/DHAN/etc, content_type: question/update/all
  
  try {
    // Get user pincode
    const userRes = await pool.query(`SELECT pincode FROM users WHERE id = $1`, [req.user.id]);
    const userPin = userRes.rows[0]?.pincode || '000000';

    // Build query to UNION questions and updates
    let query = `
      SELECT 'question' as type, q.id, q.content, q.category_id, q.location, q.relates_count, q.created_at, u.masked_phone 
      FROM questions q JOIN users u ON q.user_id = u.id
      WHERE q.status = 'approved'
      UNION ALL
      SELECT 'update' as type, up.id, up.content, up.category_id, up.location, up.relates_count, up.created_at, u.masked_phone 
      FROM updates up JOIN users u ON up.user_id = u.id
      WHERE up.status = 'approved'
    `;
    
    const feedRes = await pool.query(query);
    let feed = feedRes.rows;
    
    // In memory filtering for simplicity in V1
    // Filter Category
    if (cat && cat !== 'ALL') {
      feed = feed.filter(item => item.category_id === cat);
    }
    
    // Filter Content Type
    if (content_type && content_type !== 'ALL') {
      feed = feed.filter(item => item.type === content_type);
    }
    
    // Sort by latest
    feed.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    
    // Limit to 50
    res.json(feed.slice(0, 50));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Create Reflection (Question or Update)
app.post('/api/reflections', auth, async (req, res) => {
  const { type, content, category_id, question_id } = req.body; // type: 'question' or 'update'
  
  try {
    const userRes = await pool.query(`SELECT pincode FROM users WHERE id = $1`, [req.user.id]);
    const location = userRes.rows[0]?.pincode || 'Unknown';

    if (type === 'question') {
      await pool.query(
        `INSERT INTO questions (user_id, category_id, content, location) VALUES ($1, $2, $3, $4)`,
        [req.user.id, category_id, content, location]
      );
    } else if (type === 'update') {
      if (!question_id) return res.status(400).json({ error: 'Updates must link to a question_id' });
      await pool.query(
        `INSERT INTO updates (user_id, question_id, category_id, content, location) VALUES ($1, $2, $3, $4, $5)`,
        [req.user.id, question_id, category_id, content, location]
      );
    } else {
      return res.status(400).json({ error: 'Invalid type' });
    }
    
    res.json({ message: 'Reflection posted successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Relate to a Reflection
app.post('/api/reflections/:type/:id/relate', auth, async (req, res) => {
  const { type, id } = req.params; // type: question or update
  
  try {
    // Attempt to insert relate to prevent duplicates
    await pool.query(
      `INSERT INTO relates (user_id, content_type, content_id) VALUES ($1, $2, $3)`,
      [req.user.id, type, id]
    );
    
    // Increment count
    if (type === 'question') {
      await pool.query(`UPDATE questions SET relates_count = relates_count + 1 WHERE id = $1`, [id]);
    } else {
      await pool.query(`UPDATE updates SET relates_count = relates_count + 1 WHERE id = $1`, [id]);
    }
    
    res.json({ message: 'Relate added' });
  } catch (err) {
    if (err.code === '23505') { // Unique violation
      return res.status(400).json({ error: 'Already related' });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

// ==========================================
// MY SPACE
// ==========================================
app.get('/api/users/me/space', auth, async (req, res) => {
  try {
    const questions = await pool.query(
      `SELECT id, content, category_id, relates_count, spy_reply, created_at FROM questions WHERE user_id = $1 ORDER BY created_at DESC`,
      [req.user.id]
    );
    
    const updates = await pool.query(
      `SELECT id, content, category_id, relates_count, spy_reply, created_at FROM updates WHERE user_id = $1 ORDER BY created_at DESC`,
      [req.user.id]
    );
    
    res.json({
      questions: questions.rows,
      updates: updates.rows
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ==========================================
// FOUNDER REVIEW PANEL
// ==========================================

const adminAuth = (req, res, next) => {
  const passcode = req.header('X-Admin-Passcode');
  if (passcode === (process.env.ADMIN_PASSCODE || 'founder123')) {
    next();
  } else {
    res.status(401).json({ error: 'Admin access denied' });
  }
};

app.get('/api/admin/content', adminAuth, async (req, res) => {
  const status = req.query.status || 'pending';
  try {
    let query = `
      SELECT 'question' as type, q.id, q.content, q.category_id, q.created_at, q.status 
      FROM questions q WHERE status = $1
      UNION ALL
      SELECT 'update' as type, up.id, up.content, up.category_id, up.created_at, up.status 
      FROM updates up WHERE status = $1
      ORDER BY created_at DESC
    `;
    const feedRes = await pool.query(query, [status]);
    res.json(feedRes.rows);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/admin/:type/:id/review', adminAuth, async (req, res) => {
  const { type, id } = req.params;
  const { action, edited_text } = req.body;
  
  if (!['question', 'update'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
  
  try {
    const table = type === 'question' ? 'questions' : 'updates';
    const statusMap = { 'approve': 'approved', 'reject': 'rejected', 'feedback': 'feedback' };
    const newStatus = statusMap[action];
    
    if (!newStatus) return res.status(400).json({ error: 'Invalid action' });
    
    if (edited_text) {
      const currentRes = await pool.query(`SELECT content FROM ${table} WHERE id = $1`, [id]);
      if (currentRes.rows.length > 0) {
        const originalText = currentRes.rows[0].content;
        await pool.query(
          `INSERT INTO content_audit_log (content_type, content_id, original_text, edited_text, action) VALUES ($1, $2, $3, $4, $5)`,
          [type, id, originalText, edited_text, 'edited_and_approved']
        );
        await pool.query(`UPDATE ${table} SET content = $1, status = $2 WHERE id = $3`, [edited_text, newStatus, id]);
      }
    } else {
      await pool.query(`UPDATE ${table} SET status = $1 WHERE id = $2`, [newStatus, id]);
    }
    
    res.json({ message: 'Review applied successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`SPY Server running on port ${PORT}`));
