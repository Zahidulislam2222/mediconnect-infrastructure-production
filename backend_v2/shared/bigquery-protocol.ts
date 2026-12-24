// Stable Google API protocol identifiers, not environment-specific destinations or defaults.
// Load jobs need the BigQuery scope (the narrower insertdata scope only allows streaming inserts, which are paid).
export const BIGQUERY_LOAD_SCOPE = 'https://www.googleapis.com/auth/bigquery';
