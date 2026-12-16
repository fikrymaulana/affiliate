-- Phase 7: reports cover an explicit time window. Period dates stay for display; the window is
-- what the report counts. A daily report sent right after the morning run covers the 24 hours
-- before it, not the previous calendar day.
BEGIN;

ALTER TABLE reports
  ADD COLUMN window_start TIMESTAMPTZ,
  ADD COLUMN window_end TIMESTAMPTZ,
  ADD CONSTRAINT chk_reports_window CHECK (window_start IS NULL OR window_end > window_start);

COMMIT;
