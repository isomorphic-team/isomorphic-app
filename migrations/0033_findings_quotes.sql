-- 0033_findings_quotes: the passages a conflict finding quotes, one per page.
--
-- `review_findings.quotes` is a JSON array of {path, text, other?}, where `other` marks the
-- page in the other brain. A finding stays listed while every quote is still on its page,
-- so an edit elsewhere on a page does not hide it. NULL on a row written before this, and
-- when a quote held something the detectors redact: any change to a page then asks for the
-- finding to be checked again.
--
-- Additive: one nullable column, which writes no existing rows.

ALTER TABLE review_findings ADD COLUMN quotes TEXT;
