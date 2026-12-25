// Pure helpers shared by the OrbitGuard CLI, the demo and the Node tests.

export const STROOPS_PER_XLM = 10_000_000n;
export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
export const DEFAULT_RPC_URL = 'https://soroban-testnet.stellar.org';
export const EXPLORER = 'https://stellar.expert/explorer/testnet';

/** Contract error codes, mirrored from contracts/orbitguard/src/lib.rs. */
export const CONTRACT_ERRORS = Object.freeze({
  1: 'AlreadyInitialized',
  2: 'NotInitialized',
  3: 'Paused',
  4: 'PolicyNotFound',
  5: 'PolicyInactive',
  6: 'PolicyExpired',
  7: 'MerchantNotAllowed',
  8: 'InvalidAmount',
  9: 'ExceedsPerTxLimit',
  10: 'ExceedsWindowLimit',
  11: 'InvalidConfig',
  12: 'InsufficientBalance',
  13: 'AgentOwnedByOther',
  14: 'NotPolicyOwner',
});

/**
 * Convert an XLM amount ("100", "1.5", "0.0000001") to stroops (1 XLM = 10^7 stroops).
 * Throws on malformed input, negative values or more than 7 decimal places, so a typo
 * can never silently move the wrong amount.
 */
export function toStroops(value) {
  const str = typeof value === 'number' ? value.toString() : String(value ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid XLM amount: "${value}" (expected a positive decimal number)`);
  }
  const [whole, frac = ''] = str.split('.');
  if (frac.length > 7) {
    throw new Error(`Invalid XLM amount: "${value}" has more than 7 decimal places (XLM has 7)`);
  }
  const stroops = BigInt(whole) * STROOPS_PER_XLM + BigInt((frac + '0000000').slice(0, 7));
  if (stroops <= 0n) {
    throw new Error(`Invalid XLM amount: "${value}" must be greater than zero`);
  }
  return stroops;
}

/** Format stroops (BigInt | number | string) as a trimmed XLM string ("12.5", "0.0000001"). */
export function formatXlm(stroops) {
  const n = BigInt(stroops);
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''} XLM`;
}

/**
 * Parse an expiry argument. Accepts an ISO-8601 timestamp ("2026-12-26T12:00:00Z")
 * or a duration relative to now ("24h", "30m", "2d", "3600" seconds -> "3600s").
 * Returns unix seconds (number).
 */
export function parseExpiry(input, nowSec = Math.floor(Date.now() / 1000)) {
  const str = String(input ?? '').trim();
  const rel = /^(\d+)([smhd])$/.exec(str);
  if (rel) {
    const n = Number(rel[1]);
    const unit = { s: 1, m: 60, h: 3600, d: 86400 }[rel[2]];
    return nowSec + n * unit;
  }
  if (/^\d+$/.test(str)) return Number(str); // absolute unix seconds
  const ms = Date.parse(str);
  if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  throw new Error(`Invalid expiry: "${input}" (use e.g. 24h, 30m, 2026-12-26T12:00:00Z or unix seconds)`);
}

/** Extract the numeric contract error code from an RPC/simulation error string. */
export function contractErrorCode(errorText) {
  const m = /Error\(Contract,\s*#(\d+)\)/.exec(String(errorText ?? ''));
  return m ? Number(m[1]) : null;
}

/** Human-readable contract error name for an error string or code (or null). */
export function contractErrorName(errorText) {
  const code = typeof errorText === 'number' ? errorText : contractErrorCode(errorText);
  return code === null ? null : (CONTRACT_ERRORS[code] ?? `UnknownContractError(${code})`);
}

export function txUrl(hash) {
  return `${EXPLORER}/tx/${hash}`;
}

export function contractUrl(contractId) {
  return `${EXPLORER}/contract/${contractId}`;
}

export function accountUrl(publicKey) {
  return `${EXPLORER}/account/${publicKey}`;
}

/** Shorten an address for logs ("GABW…EARY"), keeping the full value available elsewhere. */
export function short(address, head = 6, tail = 4) {
  const s = String(address ?? '');
  return s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`;
}
