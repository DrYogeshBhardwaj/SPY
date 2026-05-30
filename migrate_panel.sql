-- Add status columns
ALTER TABLE questions ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'pending';
ALTER TABLE updates ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'pending';

-- Approve all seed data
UPDATE questions SET status = 'approved' WHERE is_seed = true;
UPDATE updates SET status = 'approved' WHERE is_seed = true;

-- Ensure pending data stays pending
UPDATE questions SET status = 'pending' WHERE status IS NULL;
UPDATE updates SET status = 'pending' WHERE status IS NULL;

-- Create Audit Log table
CREATE TABLE IF NOT EXISTS content_audit_log (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    content_type VARCHAR(20) NOT NULL, -- 'question' or 'update'
    content_id UUID NOT NULL,
    original_text TEXT NOT NULL,
    edited_text TEXT,
    action VARCHAR(50) NOT NULL, -- 'approved', 'rejected', 'edited_and_approved', 'feedback'
    reviewed_by VARCHAR(100) DEFAULT 'founder',
    reviewed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
