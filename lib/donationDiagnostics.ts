const failures = {
  INVALID_SCRAPE_SWITCH: ["configuration", "configuration", "Invalid donation scrape switch"],
  INVALID_CAMPAIGN_DATES: ["configuration", "configuration", "Invalid donation campaign dates"],
  INVALID_MANUAL_SNAPSHOT: ["configuration", "configuration", "Invalid donation fallback settings"],
  INVALID_SOURCE_PERIODS: ["coverage", "date_filter", "Donation list publication periods must be valid and non-overlapping"],
  MISSING_CAMPAIGN_START: ["coverage", "date_filter", "No donation list covers the campaign start"],
  SOURCE_COVERAGE_GAP: ["coverage", "date_filter", "Gap in donation list coverage"],
  MISSING_CURRENT_LIST: ["coverage", "date_filter", "Missing current donation list"],
  DNS_LOOKUP_FAILED: ["transport", "dns", "Donation source DNS lookup failed"],
  TLS_HANDSHAKE_FAILED: ["transport", "tls", "Donation source TLS connection failed"],
  NETWORK_FAILED: ["transport", "network", "Donation source network request failed"],
  DOWNLOAD_TIMEOUT: ["transport", "timeout", "Donation list download timed out"],
  HTTP_REDIRECT_REJECTED: ["response", "http", "Donation list HTTP redirect was rejected"],
  HTTP_STATUS_FAILED: ["response", "http", "Donation list HTTP response was unsuccessful"],
  UNEXPECTED_CONTENT_TYPE: ["response", "response_format", "Unexpected donation list content type"],
  BODY_READ_FAILED: ["response", "response_format", "Donation list response body could not be read"],
  INVALID_TABLE: ["parse", "html_table", "Unrecognized donation list table"],
  INVALID_ROW: ["parse", "html_table", "Unrecognized donation list row"],
  MISSING_ROW_FIELDS: ["parse", "html_table", "Missing donation number, date or method"],
  NO_USABLE_PURPOSES: ["filter", "purpose_filter", "Donation list has no records"],
  UNKNOWN_DATE_FORMAT: ["filter", "date_filter", "Unrecognized donation date"],
  INVALID_DONATION_DATE: ["filter", "date_filter", "Invalid donation date"],
  UNKNOWN_PAYMENT_METHOD: ["filter", "purpose_filter", "Unconfirmed campaign payment method"],
  INVALID_AMOUNT_FORMAT: ["aggregate", "amount", "Unrecognized donation amount"],
  INVALID_AMOUNT: ["aggregate", "amount", "Invalid donation amount"],
  CONFLICTING_DONATION_NUMBERS: ["aggregate", "amount", "Conflicting donation numbers"],
  UNSAFE_TOTAL: ["aggregate", "amount", "Donation total is out of range"],
  CACHE_ACCESS_FAILED: ["cache", "cache", "Donation cache access failed"],
  UNEXPECTED_REFRESH_FAILURE: ["refresh", "unexpected", "Donation refresh failed"],
} as const;

type FailureCode = keyof typeof failures;
// Offsets are relative to the start of the refresh, measured on a monotonic clock.
export type DownloadTiming = {
  fetchStartedAtMs: number;
  headersElapsedMs?: number;
  bodyElapsedMs?: number;
  abortAtMs?: number;
  fetchRejectedAtMs?: number;
  bodyRejectedAtMs?: number;
  abortToRejectionMs?: number;
};

type ResponseDetails = {
  download?: DownloadTiming;
  downloadPhase?: "awaiting_headers" | "reading_body";
  transportCodes?: string[];
  httpStatus?: number;
  contentType?: string;
  responseBytes?: number;
  declaredContentLengthBytes?: number;
};

export class DonationFailure extends Error {
  readonly code: FailureCode;
  details: ResponseDetails;

  constructor(code: FailureCode, details: ResponseDetails = {}) {
    super(failures[code][2]);
    this.code = code;
    this.details = details;
  }
}

const networkCodes = new Map<string, FailureCode>([
  ["ENOTFOUND", "DNS_LOOKUP_FAILED"],
  ["EAI_AGAIN", "DNS_LOOKUP_FAILED"],
  ["EAI_FAIL", "DNS_LOOKUP_FAILED"],
  ["ETIMEDOUT", "DOWNLOAD_TIMEOUT"],
  ["UND_ERR_CONNECT_TIMEOUT", "DOWNLOAD_TIMEOUT"],
  ["UND_ERR_HEADERS_TIMEOUT", "DOWNLOAD_TIMEOUT"],
  ["UND_ERR_BODY_TIMEOUT", "DOWNLOAD_TIMEOUT"],
  ["UND_ERR_SOCKET", "NETWORK_FAILED"],
  ["ECONNRESET", "NETWORK_FAILED"],
  ["ECONNREFUSED", "NETWORK_FAILED"],
  ["EHOSTUNREACH", "NETWORK_FAILED"],
  ["ENETUNREACH", "NETWORK_FAILED"],
  ["CERT_HAS_EXPIRED", "TLS_HANDSHAKE_FAILED"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "TLS_HANDSHAKE_FAILED"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "TLS_HANDSHAKE_FAILED"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "TLS_HANDSHAKE_FAILED"],
  ["UNABLE_TO_GET_ISSUER_CERT", "TLS_HANDSHAKE_FAILED"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "TLS_HANDSHAKE_FAILED"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "TLS_HANDSHAKE_FAILED"],
]);

export function classifyRequestFailure(error: unknown, signal: AbortSignal, readingBody = false) {
  let sawTimeout = signal.aborted && signal.reason?.name === "TimeoutError";
  let classified: FailureCode | undefined;
  const transportCodes = new Set<string>();
  const maxErrors = 8;
  const pending = [error];

  // A fired signal and a concrete socket error can coexist. Keep allowlisted
  // codes even when the timeout determines the outcome; never log error text.
  for (let index = 0; index < pending.length && index < maxErrors; index += 1) {
    const current = pending[index];
    if (!(current instanceof Error)) continue;
    sawTimeout ||= current.name === "TimeoutError";
    if (current.message === "unexpected redirect") classified ??= "HTTP_REDIRECT_REJECTED";
    const code = (current as Error & { code?: unknown }).code;
    if (typeof code === "string") {
      const mapped = networkCodes.get(code);
      if (mapped) {
        transportCodes.add(code);
        if (!classified || classified === "NETWORK_FAILED") classified = mapped;
      } else if (/^(?:ERR_TLS_|ERR_SSL_)/.test(code)) {
        classified ??= "TLS_HANDSHAKE_FAILED";
      }
    }
    if (current.cause instanceof Error) pending.push(current.cause);
    if (current instanceof AggregateError) pending.push(...current.errors.slice(0, maxErrors));
  }

  const code = classified
    ?? (sawTimeout ? "DOWNLOAD_TIMEOUT" : readingBody ? "BODY_READ_FAILED" : "NETWORK_FAILED");
  return new DonationFailure(code, {
    downloadPhase: readingBody ? "reading_body" : "awaiting_headers",
    transportCodes: transportCodes.size ? [...transportCodes] : undefined,
  });
}

const knownMediaTypes = new Set([
  "text/html", "text/plain", "text/csv", "application/json", "application/xhtml+xml",
  "application/pdf", "application/octet-stream", "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

export function donationResponseDetails(response: Response): ResponseDetails {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const declaredLength = response.headers.get("content-length");
  const length = declaredLength && /^\d+$/.test(declaredLength) ? Number(declaredLength) : NaN;
  return {
    httpStatus: response.status,
    contentType: mediaType ? (knownMediaTypes.has(mediaType) ? mediaType : "other") : "missing",
    declaredContentLengthBytes: Number.isSafeInteger(length) ? length : undefined,
  };
}

const lastReport = new Map<FailureCode, number>();

export function reportDonationFailure(
  failure: DonationFailure,
  startedAt: number,
  operation: "configuration" | "refresh" | "cache",
  throttleMs = 0,
) {
  if (throttleMs) {
    const now = Date.now();
    const previous = lastReport.get(failure.code);
    if (previous !== undefined && now - previous < throttleMs) return;
    lastReport.set(failure.code, now);
  }

  const [stage, category] = failures[failure.code];
  console.error(JSON.stringify({
    event: "donation_progress_failure",
    operation,
    stage,
    category,
    code: failure.code,
    elapsedMs: Math.round(performance.now() - startedAt),
    downloadPhase: failure.details.downloadPhase,
    download: failure.details.download,
    transportCodes: failure.details.transportCodes,
    httpStatus: failure.details.httpStatus,
    contentType: failure.details.contentType,
    responseBytes: failure.details.responseBytes,
    declaredContentLengthBytes: failure.details.declaredContentLengthBytes,
  }));
}
