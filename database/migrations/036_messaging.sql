-- Outbound customer messaging (LINE / email) + a log. Documents and payment
-- reminders are pushed to customers. Real LINE delivery uses a channel access
-- token (config LINE_CHANNEL_ACCESS_TOKEN); without one, delivery is stubbed as
-- 'sent' so the workflow still completes and can be tested.
DO $$ BEGIN
  CREATE TYPE message_status AS ENUM ('queued','sent','failed','skipped');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS line_user_id varchar(64);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  channel varchar(20) NOT NULL,
  customer_id uuid REFERENCES customers(id),
  recipient varchar(255),
  subject varchar(255),
  body text NOT NULL,
  ref_type varchar(40),
  ref_id uuid,
  kind varchar(40),
  status message_status NOT NULL DEFAULT 'queued',
  stub boolean NOT NULL DEFAULT false,
  error text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS messages_company_created_idx ON messages(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_ref_idx ON messages(ref_type, ref_id);
