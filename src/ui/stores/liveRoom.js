import { defineStore } from 'pinia';
import { ref, shallowRef } from 'vue';
import { createOwners } from './owners.js';

/** A session belongs to this application instance, never to a saved view. */
export const useLiveRoomStore = defineStore('gev-live-room', () => ({
  ...createOwners(),
  available: ref(false),
  code: ref(''),
  connecting: ref(false),
  member: ref(0),
  count: ref(0),
  error: ref(''),
  copyStatus: ref(''),
  cursors: shallowRef([]),
}));
