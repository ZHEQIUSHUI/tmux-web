import type { Moment } from './login-scene';

// What the two small rows under the scene offer; 自动 is the real season and hour.
export const SEASONS: [string, Moment['date']][] = [
  ['自动', undefined],
  ['春', [4, 3]],
  ['夏', [7, 15]],
  ['秋', [11, 10]],
  ['冬', [1, 15]],
];
export const HOURS: [string, Moment['hour']][] = [
  ['自动', undefined],
  ['日出', 6.6],
  ['正午', 12],
  ['日落', 17.6],
  ['夜晚', 23],
];
