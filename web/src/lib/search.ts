export type SearchValues = Record<string, string | string[]>;

// URLSearchParams in both directions, so the router keeps every value as a string and keeps
// repeated keys. TanStack's default JSON parsing would rewrite the signed OAuth query on load.
export function parseSearch(search: string): SearchValues {
  const values: SearchValues = {};
  for (const [key, value] of new URLSearchParams(search)) {
    const previous = values[key];
    values[key] =
      previous === undefined ? value : [...(Array.isArray(previous) ? previous : [previous]), value];
  }
  return values;
}

export function stringifySearch(values: Record<string, unknown>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}
