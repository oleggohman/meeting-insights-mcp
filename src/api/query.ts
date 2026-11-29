// Query string builder: skips undefined, repeats arrays, stringifies booleans and numbers.

export type QueryScalar = string | number | boolean;
export type QueryParams = Record<string, QueryScalar | readonly QueryScalar[] | undefined>;

/** Returns `?a=1&b=x` or `""` when nothing is set. */
export function buildQuery(params: QueryParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const values: readonly QueryScalar[] = Array.isArray(value) ? value : [value as QueryScalar];
    for (const v of values) search.append(key, String(v));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}
