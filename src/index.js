import 'dotenv/config';
import express from 'express';
import morgan from 'morgan';
import fs from 'fs';
import path from 'path';
import { pool, withTx } from './db.js';
import { generateSummaryImage } from './image.js';

const app = express();
app.use(express.json());
app.use(morgan('dev'));

const PORT = process.env.PORT || 4000;
const CACHE_DIR = process.env.CACHE_DIR || './cache';
const SUMMARY_IMG_PATH = path.join(CACHE_DIR, 'summary.png');

// ===== Utilities =====
function badRequest(res, details) {
  return res.status(400).json({ error: 'Validation failed', details });
}
function serviceUnavailable(res, apiName) {
  return res.status(503).json({ error: 'External data source unavailable', details: `Could not fetch data from ${apiName}` });
}
function internalError(res) {
  return res.status(500).json({ error: 'Internal server error' });
}

// Required field validation helper for country rows (DB integrity already enforces most)
function validateCountryRow(row) {
  const details = {};
  if (!row.name) details.name = 'is required';
  if (row.population == null) details.population = 'is required';
  if (!row.currency_code && row.currency_code !== null) details.currency_code = 'is required';
  return Object.keys(details).length ? details : null;
}

// ===== Endpoints =====

// POST /countries/refresh
app.post('/countries/refresh', async (req, res) => {
  try {
    // Fetch countries
    const countriesUrl = 'https://restcountries.com/v2/all?fields=name,capital,region,population,flag,currencies';
    const [countriesResp, ratesResp] = await Promise.all([
      fetch(countriesUrl),
      fetch('https://open.er-api.com/v6/latest/USD')
    ]);

    if (!countriesResp.ok) return serviceUnavailable(res, 'restcountries');
    if (!ratesResp.ok) return serviceUnavailable(res, 'open.er-api');

    const countriesRaw = await countriesResp.json();
    const ratesJson = await ratesResp.json();
    const rates = ratesJson?.rates || null;

    // Prepare transformed rows
    const nowIso = new Date().toISOString();

    const transformed = countriesRaw.map(c => {
      const currencyCode = Array.isArray(c.currencies) && c.currencies.length > 0 && c.currencies[0]?.code ? c.currencies[0].code : null;
      let exchangeRate = null;
      let estimatedGdp = null;
      if (!currencyCode) {
        exchangeRate = null;
        estimatedGdp = 0; // per spec when currencies array is empty
      } else if (!rates || !(currencyCode in rates)) {
        exchangeRate = null;
        estimatedGdp = null; // per spec when code not in rates
      } else {
        exchangeRate = Number(rates[currencyCode]);
        const multiplier = Math.floor(Math.random() * (2000 - 1000 + 1)) + 1000; // 1000..2000
        if (exchangeRate > 0) {
          estimatedGdp = (Number(c.population) * multiplier) / exchangeRate;
        } else {
          estimatedGdp = null;
        }
      }
      return {
        name: c.name,
        capital: c.capital ?? null,
        region: c.region ?? null,
        population: Number(c.population) || 0,
        currency_code: currencyCode,
        exchange_rate: exchangeRate,
        estimated_gdp: estimatedGdp,
        flag_url: c.flag ?? null,
        last_refreshed_at: nowIso
      };
    });

    // All external fetches succeeded — write within a transaction
    await withTx(async (client) => {
      for (const row of transformed) {
        const err = validateCountryRow(row) || null; // basic requireds
        if (err) throw new Error('Row validation failed');
        await client.query(
          `INSERT INTO countries
            (name, capital, region, population, currency_code, exchange_rate, estimated_gdp, flag_url, last_refreshed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (name_lower) DO UPDATE SET
             capital = EXCLUDED.capital,
             region = EXCLUDED.region,
             population = EXCLUDED.population,
             currency_code = EXCLUDED.currency_code,
             exchange_rate = EXCLUDED.exchange_rate,
             estimated_gdp = EXCLUDED.estimated_gdp,
             flag_url = EXCLUDED.flag_url,
             last_refreshed_at = EXCLUDED.last_refreshed_at
          `,
          [
            row.name, row.capital, row.region, row.population,
            row.currency_code, row.exchange_rate, row.estimated_gdp,
            row.flag_url, row.last_refreshed_at
          ]
        );
      }

      // Update global last refresh timestamp
      await client.query(
        `INSERT INTO app_state(key, value, updated_at)
         VALUES ('last_refreshed_at', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [nowIso]
      );
    });

    // Generate summary image AFTER commit
    try {
      const { rows: countRows } = await pool.query('SELECT COUNT(*)::int AS c FROM countries');
      const total = countRows[0]?.c || 0;
      const { rows: topRows } = await pool.query(
        `SELECT name, estimated_gdp FROM countries
         WHERE estimated_gdp IS NOT NULL
         ORDER BY estimated_gdp DESC NULLS LAST
         LIMIT 5`
      );
      const { rows: stateRows } = await pool.query("SELECT value FROM app_state WHERE key='last_refreshed_at'");
      const lastRefreshedAt = stateRows[0]?.value ?? null;

      generateSummaryImage({
        total,
        top5: topRows,
        lastRefreshedAt,
        outPath: SUMMARY_IMG_PATH
      });
    } catch (imgErr) {
      console.error('Failed to generate summary image:', imgErr.message);
      // Do not fail the refresh if image fails
    }

    return res.status(200).json({ ok: true });
  } catch (e) {
    if (e.message === 'Row validation failed') return badRequest(res, { row: 'invalid data during refresh' });
    console.error(e);
    return internalError(res);
  }
});

// GET /countries (filters & sorting)
app.get('/countries', async (req, res) => {
  try {
    const { region, currency, sort } = req.query;

    const clauses = [];
    const params = [];

    if (region) { params.push(region); clauses.push(`region = $${params.length}`); }
    if (currency) { params.push(currency); clauses.push(`currency_code = $${params.length}`); }

    let order = 'name ASC';
    switch (sort) {
      case 'gdp_desc': order = 'estimated_gdp DESC NULLS LAST'; break;
      case 'gdp_asc': order = 'estimated_gdp ASC NULLS FIRST'; break;
      case 'population_desc': order = 'population DESC'; break;
      case 'population_asc': order = 'population ASC'; break;
      case 'name_desc': order = 'name DESC'; break;
      case 'name_asc': order = 'name ASC'; break;
      default: break;
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT id, name, capital, region, population, currency_code, exchange_rate, estimated_gdp, flag_url, last_refreshed_at
       FROM countries ${where}
       ORDER BY ${order}`,
      params
    );
    return res.json(rows);
  } catch (e) {
    console.error(e);
    return internalError(res);
  }
});

// GET /countries/image
app.get('/countries/image', async (req, res) => {
  try {
    if (!fs.existsSync(SUMMARY_IMG_PATH)) {
      return res.status(404).json({ error: 'Summary image not found' });
    }
    res.setHeader('Content-Type', 'image/png');
    fs.createReadStream(SUMMARY_IMG_PATH).pipe(res);
  } catch (e) {
    console.error(e);
    return internalError(res);
  }
});

// GET /countries/:name (case-insensitive)
app.get('/countries/:name', async (req, res) => {
  try {
    const { name } = req.params;
    const { rows } = await pool.query(
      `SELECT id, name, capital, region, population, currency_code, exchange_rate, estimated_gdp, flag_url, last_refreshed_at
       FROM countries WHERE name_lower = lower($1)`,
      [name]
    );
    if (!rows.length) return res.status(404).json({ error: 'Country not found' });
    return res.json(rows[0]);
  } catch (e) {
    console.error(e);
    return internalError(res);
  }
});

// DELETE /countries/:name
app.delete('/countries/:name', async (req, res) => {
  try {
    const { name } = req.params;
    const { rowCount } = await pool.query('DELETE FROM countries WHERE name_lower = lower($1)', [name]);
    if (rowCount === 0) return res.status(404).json({ error: 'Country not found' });
    return res.json({ ok: true });
  } catch (e) {
    console.error(e);
    return internalError(res);
  }
});

// GET /status
app.get('/status', async (req, res) => {
  try {
    const [{ rows: countRows }, { rows: stateRows }] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total_countries FROM countries'),
      pool.query("SELECT value AS last_refreshed_at FROM app_state WHERE key='last_refreshed_at'")
    ]);
    return res.json({
      total_countries: countRows[0]?.total_countries || 0,
      last_refreshed_at: stateRows[0]?.last_refreshed_at || null
    });
  } catch (e) {
    console.error(e);
    return internalError(res);
  }
});

// 404 fallback (JSON only)
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));