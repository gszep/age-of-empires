import { expect, test } from 'vitest';
import { motionEvidence, measure } from './compare.mjs';

const observations = (change, dx=5) => Array.from({length:15}, (_,i) => ({x:35+i*dx,y:140,pose:i*change}));
const score = frames => motionEvidence(frames,24,(a,b)=>Math.abs(a-b)).bouts;

test('pose changes and position changes are independent', () => {
  expect(score(observations(0))).toEqual([{start:1,end:14,status:'low change'}]);
  expect(score(observations(.06))).toEqual([{start:1,end:14,status:'pose changed'}]);
  expect(score(observations(.6,0))).toEqual([]);
});

test('gaps or jump cuts never extend a suspicious interval', () => {
  const frames=observations(.03);
  frames[4]=null; frames[8].pose=null; frames[10].x=200;
  expect(score(frames)).toEqual([{start:6,end:9,status:'unscored'}]);
  expect(() => measure([...frames,null],24)).toThrow('Insufficient');
  expect(score(observations(0,1))).toEqual([]);
});
