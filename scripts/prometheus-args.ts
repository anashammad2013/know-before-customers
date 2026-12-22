/** Shared with the tests, because leaving either flag out loses data without any error. */
export const PROMETHEUS_ARGS = [
  '--web.enable-otlp-receiver',
  // Starts every new series at 0. Otherwise increase() skips the first batch, which may be the first failures.
  '--enable-feature=created-timestamp-zero-ingestion',
  '--log.level=warn',
];
