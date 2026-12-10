-- Migration: 20261110160000_invoice_items_is_free.sql
-- Description: Add is_free boolean column to invoice_items to reliably persist explicit ₹0 free medicines

ALTER TABLE public.invoice_items
ADD COLUMN IF NOT EXISTS is_free boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.invoice_items.is_free IS 'Indicates whether the line item is an explicitly entered free medicine (₹0), distinguishing it from unpriced draft medicines.';

-- Backfill historical finalized invoices:
-- Invoices that are already ISSUED, PARTIALLY_PAID, or PAID have had their pricing approved.
-- If a medicine item in an issued/paid invoice has unit_price = 0, it was explicitly issued as free.
UPDATE public.invoice_items ii
SET is_free = true
FROM public.invoices i
WHERE ii.invoice_id = i.id
  AND ii.unit_price = 0
  AND i.status IN ('ISSUED', 'PARTIALLY_PAID', 'PAID')
  AND (ii.description ILIKE 'rx:%' OR ii.description ILIKE '%medicine%');