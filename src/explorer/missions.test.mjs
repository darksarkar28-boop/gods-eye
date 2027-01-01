import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MISSIONS,
  activeStreak,
  answerMission,
  emptyProfile,
  mergeProfiles,
  missionForDay,
  normalizeProfile,
  utcDay,
} from './missions.js';

test('the daily challenge changes by UTC day and cycles through all destinations', () => {
  assert.equal(
    utcDay(Date.UTC(2026, 0, 1, 23, 59)),
    utcDay(Date.UTC(2026, 0, 1)),
  );
  assert.equal(utcDay(Date.UTC(2026, 0, 2)), utcDay(Date.UTC(2026, 0, 1)) + 1);
  assert.equal(
    new Set(MISSIONS.map((_, i) => missionForDay(i).id)).size,
    MISSIONS.length,
  );
});

test('only a correct answer records a discovery and each day counts at most once', () => {
  const day = 20000;
  const mission = missionForDay(day);
  assert.equal(
    answerMission(
      emptyProfile(),
      mission.id,
      (mission.answer + 1) % mission.choices.length,
      day,
    ),
    null,
  );
  const one = answerMission(emptyProfile(), mission.id, mission.answer, day);
  assert.deepEqual(
    [one.completed, one.streak, one.bestStreak],
    [[mission.id], 1, 1],
  );
  const repeat = answerMission(one, mission.id, mission.answer, day);
  assert.deepEqual(repeat, one);
  const tomorrow = missionForDay(day + 1);
  const two = answerMission(repeat, tomorrow.id, tomorrow.answer, day + 1);
  assert.equal(two.streak, 2);
  assert.equal(activeStreak(two, day + 2), 2);
  assert.equal(activeStreak(two, day + 3), 0);
  const later = missionForDay(day + 3);
  const reset = answerMission(two, later.id, later.answer, day + 3);
  assert.equal(reset.streak, 1);
  assert.equal(reset.bestStreak, 2);
  const old = missionForDay(day);
  assert.equal(
    answerMission(reset, old.id, old.answer, day).lastDaily,
    day + 3,
  );
});

test('other missions earn discoveries without awarding the daily streak', () => {
  const day = 20000;
  const mission = MISSIONS.find((item) => item.id !== missionForDay(day).id);
  const result = answerMission(emptyProfile(), mission.id, mission.answer, day);
  assert.deepEqual(result.completed, [mission.id]);
  assert.equal(result.lastDaily, null);
  assert.equal(result.streak, 0);
});

test('saved data is validated and progress from two browser tabs is merged', () => {
  assert.deepEqual(normalizeProfile(null), emptyProfile());
  const a = {
    completed: ['fuji', 'invalid', 'fuji'],
    lastDaily: 20,
    streak: 3,
    bestStreak: 3,
  };
  const b = { completed: ['reef'], lastDaily: 21, streak: 4, bestStreak: 4 };
  assert.deepEqual(mergeProfiles(a, b), {
    completed: ['fuji', 'reef'],
    lastDaily: 21,
    streak: 4,
    bestStreak: 4,
  });
  assert.equal(
    normalizeProfile({ streak: -3, lastDaily: 'yesterday' }).streak,
    0,
  );
});
