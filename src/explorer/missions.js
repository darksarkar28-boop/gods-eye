import { msg } from '../i18n/index.js';

// Each answer opens the place being discovered on the globe. These missions
// use fixed geographic facts, so they work without live feeds or API keys.
export const MISSIONS = Object.freeze([
  {
    id: 'fuji',
    title: msg('Mount Fuji'),
    question: msg('Which country is Mount Fuji in?'),
    choices: [msg('Japan'), msg('Iceland'), msg('Kenya')],
    answer: 0,
    destination: { lon: 138.7274, lat: 35.3606, height: 60000 },
  },
  {
    id: 'canyon',
    title: msg('Grand Canyon'),
    question: msg('Which country is the Grand Canyon in?'),
    choices: [msg('Chile'), msg('United States'), msg('Mongolia')],
    answer: 1,
    destination: { lon: -112.1129, lat: 36.1069, height: 90000 },
  },
  {
    id: 'reef',
    title: msg('Great Barrier Reef'),
    question: msg('Which country is beside the Great Barrier Reef?'),
    choices: [msg('Australia'), msg('India'), msg('Brazil')],
    answer: 0,
    destination: { lon: 147.7, lat: -18.3, height: 250000 },
  },
  {
    id: 'kilimanjaro',
    title: msg('Mount Kilimanjaro'),
    question: msg('Which country is Mount Kilimanjaro in?'),
    choices: [msg('Nepal'), msg('Tanzania'), msg('Canada')],
    answer: 1,
    destination: { lon: 37.3556, lat: -3.0674, height: 70000 },
  },
  {
    id: 'everest',
    title: msg('Mount Everest'),
    question: msg(
      'Mount Everest lies on the border of Nepal and which country?',
    ),
    choices: [msg('China'), msg('Peru'), msg('Norway')],
    answer: 0,
    destination: { lon: 86.925, lat: 27.9881, height: 75000 },
  },
  {
    id: 'iguazu',
    title: msg('Iguazú Falls'),
    question: msg(
      'Iguazú Falls is on the border of Argentina and which country?',
    ),
    choices: [msg('Egypt'), msg('Brazil'), msg('Japan')],
    answer: 1,
    destination: { lon: -54.4367, lat: -25.6953, height: 50000 },
  },
]);

export const DAY_MS = 86400000;
export const utcDay = (time = Date.now()) => Math.floor(time / DAY_MS);

export function missionForDay(day) {
  return MISSIONS[
    ((day % MISSIONS.length) + MISSIONS.length) % MISSIONS.length
  ];
}

export function emptyProfile() {
  return { completed: [], lastDaily: null, streak: 0, bestStreak: 0 };
}

export function normalizeProfile(value) {
  if (!value || typeof value !== 'object') return emptyProfile();
  const valid = new Set(MISSIONS.map(({ id }) => id));
  const count = (number) =>
    Number.isSafeInteger(number) && number >= 0 ? number : 0;
  return {
    completed: [
      ...new Set(
        Array.isArray(value.completed)
          ? value.completed.filter((id) => valid.has(id))
          : [],
      ),
    ].sort(),
    lastDaily: Number.isSafeInteger(value.lastDaily) ? value.lastDaily : null,
    streak: count(value.streak),
    bestStreak: count(value.bestStreak),
  };
}

export function mergeProfiles(first, second) {
  const a = normalizeProfile(first);
  const b = normalizeProfile(second);
  const latest =
    (a.lastDaily ?? -Infinity) >= (b.lastDaily ?? -Infinity) ? a : b;
  return {
    completed: [...new Set([...a.completed, ...b.completed])].sort(),
    lastDaily: latest.lastDaily,
    streak:
      a.lastDaily === b.lastDaily
        ? Math.max(a.streak, b.streak)
        : latest.streak,
    bestStreak: Math.max(a.bestStreak, b.bestStreak),
  };
}

/** A correct answer records the mission and, once per UTC day, its streak. */
export function answerMission(profile, id, choice, day) {
  const mission = MISSIONS.find((entry) => entry.id === id);
  if (!mission || choice !== mission.answer || !Number.isSafeInteger(day))
    return null;
  const next = normalizeProfile(profile);
  if (!next.completed.includes(id)) next.completed.push(id);
  next.completed.sort();
  if (
    missionForDay(day).id === id &&
    (next.lastDaily === null || day > next.lastDaily)
  ) {
    next.streak = next.lastDaily === day - 1 ? next.streak + 1 : 1;
    next.lastDaily = day;
    next.bestStreak = Math.max(next.bestStreak, next.streak);
  }
  return next;
}

export function activeStreak(profile, day) {
  const saved = normalizeProfile(profile);
  return saved.lastDaily === day || saved.lastDaily === day - 1
    ? saved.streak
    : 0;
}
