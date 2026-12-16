-- Executed by the postgres image on first initialization of the data volume only.
-- The application schema lives in POSTGRES_DB; n8n gets its own database.
CREATE DATABASE n8n;
