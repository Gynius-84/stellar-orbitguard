import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTRACT_ERRORS,
  STROOPS_PER_XLM,
  contractErrorCode,
  contractErrorName,
  formatXlm,
  parseExpiry,
  short,
  toStroops,
  txUrl,
} from '../cli/lib.mjs';

test('toStroops converts whole and fractional XLM to stroops', () => {
  assert.equal(toStroops('1'), 10_000_000n);
  assert.equal(toStroops('100'), 1_000_000_000n);
  assert.equal(toStroops('1.5'), 15_000_000n);
  assert.equal(toStroops('0.0000001'), 1n);
  assert.equal(toStroops('123.4567891'), 1_234_567_891n);
  assert.equal(toStroops(2), 20_000_000n);
});

test('toStroops rejects malformed, negative, zero and over-precise amounts', () => {
  for (const bad of ['', '  ', 'abc', '-1', '1.2.3', '1,5', '0', '0.0', '0.00000001', '1.23456789', null, undefined, NaN]) {
    assert.throws(() => toStroops(bad), /Invalid XLM amount/, `expected "${bad}" to be rejected`);
  }
});

test('formatXlm renders trimmed XLM amounts', () => {
  assert.equal(formatXlm(0n), '0 XLM');
  assert.equal(formatXlm(10_000_000n), '1 XLM');
  assert.equal(formatXlm(15_000_000n), '1.5 XLM');
  assert.equal(formatXlm(1n), '0.0000001 XLM');
  assert.equal(formatXlm(STROOPS_PER_XLM * 1000n + 2_500_000n), '1000.25 XLM');
  assert.equal(formatXlm('-15000000'), '-1.5 XLM');
});

test('formatXlm round-trips toStroops output', () => {
  for (const xlm of ['0.1', '2.0000001', '999.9999999', '42']) {
    assert.equal(formatXlm(toStroops(xlm)), `${xlm} XLM`);
  }
});

test('parseExpiry accepts relative durations', () => {
  const now = 1_800_000_000;
  assert.equal(parseExpiry('30s', now), now + 30);
  assert.equal(parseExpiry('15m', now), now + 900);
  assert.equal(parseExpiry('24h', now), now + 86400);
  assert.equal(parseExpiry('2d', now), now + 172800);
});

test('parseExpiry accepts ISO dates and unix seconds', () => {
  assert.equal(parseExpiry('2026-12-26T00:00:00Z'), 1798243200);
  assert.equal(parseExpiry('1800003600'), 1800003600);
});

test('parseExpiry rejects garbage', () => {
  assert.throws(() => parseExpiry('tomorrow'), /Invalid expiry/);
  assert.throws(() => parseExpiry(''), /Invalid expiry/);
  assert.throws(() => parseExpiry('5w'), /Invalid expiry/);
});

test('contract error codes map to the names used by the Rust contract', () => {
  assert.equal(contractErrorCode('HostError: Error(Contract, #9)'), 9);
  assert.equal(contractErrorCode('HostError: Error(Contract, #10)'), 10);
  assert.equal(contractErrorCode('something else'), null);
  assert.equal(contractErrorName('HostError: Error(Contract, #9)'), 'ExceedsPerTxLimit');
  assert.equal(contractErrorName('HostError: Error(Contract, #10)'), 'ExceedsWindowLimit');
  assert.equal(contractErrorName('HostError: Error(Contract, #5)'), 'PolicyInactive');
  assert.equal(contractErrorName('HostError: Error(Contract, #7)'), 'MerchantNotAllowed');
  assert.equal(contractErrorName('HostError: Error(Contract, #99)'), 'UnknownContractError(99)');
  assert.equal(contractErrorName(3), 'Paused');
  assert.equal(contractErrorName('no code here'), null);
});

test('every contract error code has a name', () => {
  const codes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
  for (const code of codes) {
    assert.equal(typeof CONTRACT_ERRORS[code], 'string');
    assert.notEqual(CONTRACT_ERRORS[code], `UnknownContractError(${code})`);
  }
});

test('short() abbreviates addresses without hiding the tail', () => {
  const a = 'GABWS4EJLLFIMZK73BWDXUNGJTZZAMFOGOL3HJ2QUGEFKI4VDD42EARY';
  const s = short(a);
  assert.equal(s.startsWith('GABWS4'), true);
  assert.equal(s.endsWith('EARY'), true);
  assert.equal(s.length < a.length, true);
  assert.equal(short('short'), 'short');
});

test('txUrl points at the testnet explorer', () => {
  assert.equal(
    txUrl('abc'),
    'https://stellar.expert/explorer/testnet/tx/abc',
  );
});
