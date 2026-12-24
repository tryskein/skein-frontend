/**
 * sk-1272 — which task follows the one a review mark took out of the list.
 *
 * The ids are deliberately out of order: the neighbour is a place in the
 * visible order, never the next id.
 */
import { describe, expect, test } from 'vitest';
import { nextAfterReview as decide } from '../nextAfterReview';

/** The whole list was loaded, unless the case says otherwise. */
const nextAfterReview = (before: string[], after: string[], id: string, hadMore = false) =>
  decide(before, after, id, hadMore);

const open = (id: string) => ({ kind: 'open', id });
const KEEP = { kind: 'keep' };
const CLOSE = { kind: 'close' };

describe('the marked task left the list', () => {
  test('from the middle: the row below it', () => {
    expect(nextAfterReview(['t-9', 't-2', 't-7', 't-1'], ['t-9', 't-7', 't-1'], 't-2')).toEqual(open('t-7'));
  });

  test('from the end: the row above it', () => {
    expect(nextAfterReview(['t-9', 't-2', 't-7'], ['t-9', 't-2'], 't-7')).toEqual(open('t-2'));
  });

  test('it was the only row and the list is empty: close the card', () => {
    expect(nextAfterReview(['t-9'], [], 't-9')).toEqual(CLOSE);
  });
});

describe('neighbours left together with it', () => {
  test('the row right below is gone too: the next remaining one below', () => {
    expect(
      nextAfterReview(['t-9', 't-2', 't-7', 't-5', 't-1'], ['t-9', 't-5', 't-1'], 't-2'),
    ).toEqual(open('t-5'));
  });

  test('nothing remains below: the row above', () => {
    expect(nextAfterReview(['t-9', 't-2', 't-7', 't-5'], ['t-9', 't-2'], 't-7')).toEqual(open('t-2'));
  });

  test('nothing remains below and the row right above is gone: the next remaining one above', () => {
    expect(nextAfterReview(['t-9', 't-4', 't-2', 't-7', 't-5'], ['t-9', 't-4'], 't-7')).toEqual(open('t-4'));
  });
});

describe('a row above the last loaded one was marked', () => {
  test('the rows below left with it and a new one came: the row above', () => {
    expect(nextAfterReview(['t-9', 't-2', 't-7'], ['t-9', 't-3'], 't-2', true)).toEqual(open('t-9'));
  });
});

describe('the last loaded row was marked', () => {
  test('a new row took its place and there were more pages: open the new row', () => {
    expect(nextAfterReview(['t-9', 't-2'], ['t-9', 't-3'], 't-2', true)).toEqual(open('t-3'));
  });

  test('a new row took its place but the list was whole: the row above', () => {
    expect(nextAfterReview(['t-9', 't-2'], ['t-9', 't-3'], 't-2', false)).toEqual(open('t-9'));
  });

  test('a new row appeared elsewhere: the row above', () => {
    expect(nextAfterReview(['t-9', 't-4', 't-2'], ['t-3', 't-9', 't-4'], 't-2', true)).toEqual(open('t-4'));
  });

  test.each([true, false])('only new rows are left, more pages %s: the first of them', (hadMore) => {
    expect(nextAfterReview(['t-9', 't-2'], ['t-8', 't-3'], 't-2', hadMore)).toEqual(open('t-8'));
  });
});

describe('the selection stays', () => {
  test('the task is still in the list', () => {
    expect(nextAfterReview(['t-9', 't-2', 't-7'], ['t-9', 't-2', 't-7'], 't-2')).toEqual(KEEP);
  });

  test('the task was not in the list before the mark', () => {
    expect(nextAfterReview(['t-9', 't-7'], ['t-9', 't-7'], 't-2')).toEqual(KEEP);
  });

  test('there was no list before the mark and there is none after it', () => {
    expect(nextAfterReview([], [], 't-2')).toEqual(KEEP);
  });
});
