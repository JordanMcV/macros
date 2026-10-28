-- Trigram search for foods (SDD 11.6). Enabled in M1 so later migrations can index on it.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
