<script setup>
import { formatNumber, t } from '../../../i18n/index.js';
import { useLiveRoomStore } from '../../stores/liveRoom.js';
import UiButton from '../../kit/UiButton.vue';

const room = useLiveRoomStore();
const tint = (id) => 'hsl(' + ((id * 137 + 50) % 360) + ' 90% 73%)';
</script>

<template>
  <section v-if="room.available" class="tools-section live-room" :aria-label="t('Live room')">
    <h3 class="data-layer-group-heading tools-heading">{{ t('Live room') }}</h3>
    <div class="live-room__body">
      <p>{{ t('Anyone with the code can edit. Pointers, layers, new drawings and public pins are shared. Room items disappear when you leave.') }}</p>
      <p v-if="room.member" class="live-room__count" role="status">
        <span :style="{ color: tint(room.member) }">{{ t('You · {id}', { id: formatNumber(room.member) }) }}</span>
        <span>{{ t('In room · {count}/50', { count: formatNumber(room.count) }) }}</span>
      </p>
      <input id="live-room-code" v-model="room.code" class="gev-field" dir="ltr"
        :aria-label="t('Room code')" :placeholder="t('Room code')" maxlength="32"
        autocomplete="off" spellcheck="false" autocapitalize="none"
        :readonly="Boolean(room.member) || room.connecting"
        @focus="room.member && $event.target.select()"
        @keydown.enter.prevent.stop="room.act('join')" />
      <div class="live-room__actions">
        <template v-if="room.member">
          <UiButton id="room-copy" variant="primary" @click="room.act('copy')">{{ t('Copy code') }}</UiButton>
          <UiButton id="room-leave" variant="action" tone="danger" @click="room.act('leave')">{{ t('Leave room') }}</UiButton>
        </template>
        <template v-else-if="room.connecting">
          <span role="status">{{ t('Connecting…') }}</span>
          <UiButton variant="action" @click="room.act('leave')">{{ t('Cancel') }}</UiButton>
        </template>
        <template v-else>
          <UiButton id="room-create" :variant="room.code ? 'action' : 'primary'" @click="room.act('create')">{{ t('Start room') }}</UiButton>
          <UiButton id="room-join" :variant="room.code ? 'primary' : 'action'" :disabled="!room.code.trim()" @click="room.act('join')">{{ t('Join room') }}</UiButton>
        </template>
      </div>
      <p v-if="room.copyStatus" role="status">{{ room.copyStatus === 'copied' ? t('Code copied') : t('Copy failed') }}</p>
      <p v-if="room.error" role="alert">
        <template v-if="room.error === 'code'">{{ t('Invalid or expired room code.') }}</template>
        <template v-else-if="room.error === 'full'">{{ t('Room full. Try again later.') }}</template>
        <template v-else-if="room.error === 'limit'">{{ t('Room size limit reached.') }}</template>
        <template v-else-if="room.error === 'sync'">{{ t('Some room items could not load.') }}</template>
        <template v-else>{{ t('Could not connect. Try again.') }}</template>
      </p>
    </div>
    <Teleport to="body">
      <div v-for="cursor in room.cursors" :key="cursor.member" class="room-cursor" aria-hidden="true"
        :style="{ color: tint(cursor.member), transform: 'translate(' + cursor.x + 'px,' + cursor.y + 'px)' }">
        <svg width="17" height="20" viewBox="0 0 17 20">
          <path d="M1 1 L15 12 L9 12 L6 18 Z" fill="currentColor" stroke="#061018" stroke-width="1.5" />
        </svg>
        <bdi>{{ formatNumber(cursor.member) }}</bdi>
      </div>
    </Teleport>
  </section>
</template>
