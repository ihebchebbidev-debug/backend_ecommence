import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBatchOnePricedOption } from '../src/rest/router.js';

// A bulk product_options INSERT must never leave a product with two priced options:
// checkout prices from the first by sort order and silently drops the second's prices.
const priced = (pid, value) => ({ product_id: pid, values: [value], value_details: { [value]: { price: 50 } } });
const plain = (pid, value) => ({ product_id: pid, values: [value] });

test('rejects two new priced options for the same product in one batch', () => {
  assert.throws(() => assertBatchOnePricedOption([priced('P', 'Red'), priced('P', 'XL')]), /OPTION_DETAILS|seule option/);
});

test('allows one priced option plus plain options in a batch', () => {
  assert.doesNotThrow(() => assertBatchOnePricedOption([priced('P', 'Red'), plain('P', 'Small'), plain('P', 'Large')]));
});

test('allows one priced option per product across different products in one batch', () => {
  assert.doesNotThrow(() => assertBatchOnePricedOption([priced('P1', 'Red'), priced('P2', 'Blue')]));
});

test('rejects two priced options even when product_id is missing (grouped together)', () => {
  assert.throws(() => assertBatchOnePricedOption([priced(undefined, 'Red'), priced(undefined, 'XL')]), /OPTION_DETAILS|seule option/);
});

test('ignores rows without value_details', () => {
  assert.doesNotThrow(() => assertBatchOnePricedOption([plain('P', 'A'), plain('P', 'B')]));
});

test('accepts value_details as a JSON string (same as the DB write path)', () => {
  const asString = { product_id: 'P', values: ['Red'], value_details: JSON.stringify({ Red: { price: 50 } }) };
  assert.throws(() => assertBatchOnePricedOption([asString, priced('P', 'XL')]), /OPTION_DETAILS|seule option/);
});
