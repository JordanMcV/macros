import { DuckDBInstance } from "@duckdb/node-api";

export interface SnapshotRow {
  code: string;
  name: string;
  countries: string[];
  kcal: number | null;
  fat?: number;
  modified: number;
  rev?: number;
}

const text = (value: string | null) => (value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`);
const float = (value: number | null) => (value === null ? "NULL::FLOAT" : `${value}::FLOAT`);

function nutriment(name: string, value: number | null, unit: string) {
  return `{'name': ${text(name)}, 'value': ${float(value)}, '100g': ${float(value)}, 'serving': NULL::FLOAT, 'unit': ${text(unit)}, 'prepared_value': NULL::FLOAT, 'prepared_100g': NULL::FLOAT, 'prepared_serving': NULL::FLOAT, 'prepared_unit': NULL::VARCHAR}`;
}

function select(row: SnapshotRow) {
  const nutriments = [
    ...(row.kcal === null ? [] : [nutriment("energy-kcal", row.kcal, "kcal")]),
    ...(row.fat === undefined ? [] : [nutriment("fat", row.fat, "g")]),
    nutriment("nova-group", 4, ""),
  ];
  return `SELECT
    ${text(row.code)} AS code,
    [{'lang': 'main', 'text': ${text(row.name)}}] AS product_name,
    'Brand' AS brands,
    [${row.countries.map(text).join(", ")}]::VARCHAR[] AS countries_tags,
    [${nutriments.join(", ")}] AS nutriments,
    '100 g' AS serving_size,
    '100' AS serving_quantity,
    '400 g' AS quantity,
    '400' AS product_quantity,
    'g' AS product_quantity_unit,
    '100g' AS nutrition_data_per,
    ${row.modified}::BIGINT AS last_modified_t,
    ${row.rev ?? 1}::INTEGER AS rev,
    false AS obsolete`;
}

// A small file with the columns and types of the Hugging Face food.parquet export: nutriments as a
// list of structs with FLOAT values, product_name as a list of {lang, text}.
export async function writeSnapshot(path: string, rows: readonly SnapshotRow[]): Promise<void> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run(
      `COPY (${rows.map(select).join(" UNION ALL ")}) TO '${path.replaceAll("'", "''")}' (FORMAT parquet)`,
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}
