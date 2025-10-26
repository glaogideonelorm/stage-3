# Country Currency & Exchange API (Node.js + Postgres)

A small REST API that caches country data with currency exchange rates and a computed `estimated_gdp`, with a refresh job and a generated summary image.

## Requirements

- Node.js 18+
- Postgres 13+
- `psql` CLI (for the init script)

## Setup

1. **Clone & Install**
   ```bash
   npm i
   ```
2. **Create DB** (example)
   ```bash
   createdb countrydb
   ```
3. **Configure env**
   ```bash
   cp .env.example .env
   # edit DATABASE_URL and PORT
   ```
4. **Initialize schema**
   ```bash
   npm run init:db
   ```
5. **Run**
   ```bash
   npm run start
   # or: npm run dev
   ```

## Endpoints

- `POST /countries/refresh` → Fetches RestCountries + ER API, upserts into Postgres, updates global `last_refreshed_at`, and writes an image to `cache/summary.png`.
- `GET /countries` → List countries; supports filters and sorting.
  - Filters: `?region=Africa`, `?currency=NGN`
  - Sorting: `?sort=gdp_desc|gdp_asc|population_desc|population_asc|name_asc|name_desc`
- `GET /countries/:name` → Case-insensitive single country by name.
- `DELETE /countries/:name` → Deletes by name (case-insensitive).
- `GET /status` → `{ total_countries, last_refreshed_at }`.
- `GET /countries/image` → Serves `cache/summary.png` if present.

## Behavior & Rules

- **Only** `POST /countries/refresh` updates the cache.
- If a country has **multiple currencies**, only the first code is used.
- If `currencies` is **empty**:
  - `currency_code = null`, `exchange_rate = null`, `estimated_gdp = 0`.
- If `currency_code` **not in** exchange rates:
  - `exchange_rate = null`, `estimated_gdp = null`.
- `estimated_gdp = population × random(1000–2000) ÷ exchange_rate` (fresh random per refresh/country).
- **Update vs Insert** matches by `name` case-insensitively (implemented with a generated `name_lower` column).
- A **successful** refresh updates global `last_refreshed_at` and regenerates the summary image.
- If either external API fails, returns **503** and **does not modify** the DB.

## Validation & Errors (JSON only)

- 400 → `{ "error": "Validation failed", details: { ... } }`
- 404 → `{ "error": "Country not found" }`
- 500 → `{ "error": "Internal server error" }`
- 503 → `{ "error": "External data source unavailable", "details": "Could not fetch data from [API name]" }`

## Dependencies

- express, pg, dotenv, morgan, @napi-rs/canvas

## Testing Tips

- After start, run:
  ```bash
  curl -X POST http://localhost:4000/countries/refresh
  curl 'http://localhost:4000/countries?region=Africa&sort=gdp_desc'
  curl http://localhost:4000/status
  curl http://localhost:4000/countries/image --output summary.png
  ```

## Notes

- This project targets **Postgres** (your request). If you must use MySQL, swap `pg` for a MySQL client and adjust SQL (esp. generated column & UPSERT syntax).
- If you previously hit Node Canvas build errors on macOS/ARM due to Python 3.12+ removing `distutils`, this project now uses **@napi-rs/canvas** (prebuilt, no node-gyp), so the issue is resolved.
