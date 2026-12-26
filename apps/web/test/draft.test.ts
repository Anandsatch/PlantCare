import { expect, test } from 'bun:test';
import { dateAnswer, readAnswer } from '../src/draft';

const evening = new Date(2026, 11, 26, 23, 50);
const morning = new Date(2026, 11, 27, 7);

test('a kept watering answer means the same date after midnight', () => {
  for (const answer of ['today', 'yesterday'])
    expect(readAnswer(dateAnswer({ answer, day: '' }, evening), evening)).toEqual({ answer, day: '' });
  expect(readAnswer(dateAnswer({ answer: 'today', day: '' }, evening), morning)).toEqual({ answer: 'yesterday', day: '' });
  expect(readAnswer(dateAnswer({ answer: 'yesterday', day: '' }, evening), morning)).toEqual({
    answer: 'other',
    day: '2026-12-25',
  });
});

test('other answers come back as they were', () => {
  for (const kept of [
    { answer: 'other', day: '2026-12-26' },
    { answer: 'other', day: '' },
    { answer: 'unknown', day: '' },
    { answer: '', day: '' },
  ])
    expect(readAnswer(dateAnswer(kept, evening), morning)).toEqual(kept);
});
