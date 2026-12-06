import { readFileSync } from 'node:fs';

export function loadGuardedReport(path, operations, metrics) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(report?.results)) {
    throw new Error(`Invalid benchmark report ${path}: expected a results array.`);
  }

  const missing = new Set(operations);
  for (const row of report.results) {
    if (!operations.has(row?.name)) continue;
    if (!missing.delete(row.name)) {
      throw new Error(`Invalid benchmark report ${path}: duplicate benchmark "${row.name}".`);
    }
    for (const metric of metrics) {
      const value = row[metric];
      // Rounded DOM script times can be zero. Core and DX use ratios.
      if (!Number.isFinite(value) || (metric === 'ms' ? value < 0 : value <= 0)) {
        throw new Error(`Invalid benchmark report ${path}: "${row.name}" has invalid ${metric} (${JSON.stringify(value)}).`);
      }
    }
    if (metrics.includes('p50') && (row.p50 > row.p95 || row.p95 > row.p99)) {
      throw new Error(`Invalid benchmark report ${path}: "${row.name}" must have p50 <= p95 <= p99.`);
    }
  }
  if (missing.size) {
    throw new Error(`Invalid benchmark report ${path}: missing guarded benchmarks (${[...missing].join('; ')}).`);
  }
  return report;
}
