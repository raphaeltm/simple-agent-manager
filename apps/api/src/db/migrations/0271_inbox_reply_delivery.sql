-- Visibility projection only: canonical receipts stay in ProjectData.
-- Legacy unhandled replies become visible until positive delivery evidence is available.
-- Reading or changing delivery state never acknowledges a reply.
ALTER TABLE inbox_replies ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'pending'
  CHECK (delivery_state IN ('pending', 'delivered', 'failed'));
