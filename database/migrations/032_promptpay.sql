-- PromptPay account for the tenant, used to render a pay-by-QR code on invoices.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS promptpay_id varchar(20);
COMMENT ON COLUMN companies.promptpay_id IS 'PromptPay mobile/national-id/e-wallet used to build the invoice payment QR.';
