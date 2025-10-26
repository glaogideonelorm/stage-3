-- Create extension for numeric math if needed
CREATE TABLE IF NOT EXISTS countries (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  name_lower TEXT GENERATED ALWAYS AS (lower(name)) STORED UNIQUE,
  capital TEXT,
  region TEXT,
  population BIGINT NOT NULL,
  currency_code TEXT,
  exchange_rate NUMERIC,
  estimated_gdp NUMERIC,
  flag_url TEXT,
  last_refreshed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- helpful index for filters
CREATE INDEX IF NOT EXISTS idx_countries_region ON countries(region);
CREATE INDEX IF NOT EXISTS idx_countries_currency ON countries(currency_code);
CREATE INDEX IF NOT EXISTS idx_countries_gdp ON countries(estimated_gdp);
CREATE INDEX IF NOT EXISTS idx_countries_population ON countries(population);