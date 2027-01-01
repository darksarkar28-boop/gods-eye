<script setup>
import { storeToRefs } from 'pinia';
import { computed, ref, watch } from 'vue';
import { t, formatDate } from '../../../i18n/index.js';
import { formatWatchEntity, formatWatchRuleSummary, parseKeywords } from '../../../annotations/watchZoneRules.js';
import { DRAW_COLOR_CSS } from '../../../annotations/drawMarks.js';
import UiButton from '../../kit/UiButton.vue';
import UiCheckbox from '../../kit/UiCheckbox.vue';
import UiSelect from '../../kit/UiSelect.js';
import UiCloseButton from '../../kit/UiCloseButton.vue';
import UiIcon from '../../kit/UiIcon.vue';
import { useDisplayStore } from '../../stores/display.js';

// TOOLS ▸ Draw ▸ Watch Zones (Y1-10):
// Rule editor for saving any drawn polygon as a persistent Watch Zone,
// active zone list, and live trigger event feed.
const display = useDisplayStore();
const { draw } = storeToRefs(display);
const act = (name, ...args) => display.act(name, ...args);

const wz = computed(() => draw.value?.watchZones ?? null);
const zones = computed(() => wz.value?.zones ?? []);
const events = computed(() => wz.value?.events ?? []);
const unreadCount = computed(() => wz.value?.unreadCount ?? 0);
const editingMarkId = computed(() => wz.value?.editingMarkId ?? null);

const existingZone = computed(() =>
  zones.value.find((zone) => zone.id === wz.value?.editingZoneId),
);
const editorId = computed(() => existingZone.value?.id ?? editingMarkId.value);
const storageWarning = computed(() => {
  switch (wz.value?.storageStatus) {
    case 'conflict':
      return t('Stored Watch Zones changed or could not be read. Local edits are unsaved.');
    case 'unsaved':
    case 'unavailable':
      return t('Watch Zone changes are unsaved. Keep this tab open and retry.');
    default:
      return '';
  }
});
const hasSection = computed(() =>
  Boolean(editorId.value || zones.value.length || events.value.length || storageWarning.value),
);
const sourceWarnings = computed(() => {
  const source = { fire: t('Active Fires'), earthquake: t('Earthquakes'), news: t('News'), aircraft: t('Flights'), vessel: t('Vessels') };
  const warning = {
    disabled: t('Off'), loading: t('Loading'), unavailable: t('Unavailable'),
    stale: t('Stale'), historical: t('Snapshot'), incomplete: t('incomplete snapshot'),
  };
  return Object.entries(wz.value?.coverage ?? {})
    .filter(([, state]) => warning[state])
    .map(([kind, state]) => source[kind] + ' · ' + warning[state]);
});

const zoneName = ref('');
const draftRules = ref([]);
function draft(kind, rule = {}) {
  const base = { kind, id: rule.id, enabled: rule.enabled !== false };
  if (kind === 'fire') {
    return { ...base, minFrpMw: rule.minFrpMw ?? 50, minConfidence: rule.minConfidence ?? 'nominal' };
  }
  if (kind === 'earthquake') {
    return { ...base, minMagnitude: rule.minMagnitude ?? 4, maxDepthKm: rule.maxDepthKm ?? '' };
  }
  if (kind === 'aircraft' || kind === 'vessel') {
    return { ...base, identifier: rule.identifier ?? '', category: rule.category ?? '' };
  }
  return { ...base, keywords: (rule.keywords ?? []).join(', '), matchAll: rule.matchAll ?? false };
}

// The engine republishes every time an alert arrives. Only a change of
// editor identity should replace the user's work in progress.
watch(editorId, (id) => {
  if (!id) return;
  const zone = existingZone.value;
  const mark = draw.value?.marks?.find((m) => m.id === editingMarkId.value);
  zoneName.value = zone?.name || mark?.title || t('Watch Zone');
  draftRules.value = zone?.rules?.length
    ? zone.rules.map((rule) => draft(rule.kind, rule))
    : [draft('fire')];
}, { immediate: true });

const validNumber = (n) => Number.isFinite(n) && n >= 0;
const canSave = computed(() => draftRules.value.every((rule) => {
  if (rule.kind === 'fire') return validNumber(rule.minFrpMw);
  if (rule.kind === 'earthquake') {
    return validNumber(rule.minMagnitude) && rule.minMagnitude <= 10 &&
      (rule.maxDepthKm === '' || validNumber(rule.maxDepthKm));
  }
  if (rule.kind === 'aircraft' || rule.kind === 'vessel') {
    return Boolean(rule.identifier.trim() || rule.category.trim()) &&
      (rule.kind !== 'vessel' || !rule.identifier.trim() || /^\d{9}$/.test(rule.identifier.trim()));
  }
  return true;
}));

function saveZone() {
  if (!editorId.value || !canSave.value) return;
  act('saveWatchZone', {
    id: existingZone.value?.id,
    markId: editingMarkId.value,
    name: zoneName.value.trim(),
    rules: draftRules.value.map((rule) => ({ ...rule })),
  });
}
const timeOptions = { hour: '2-digit', minute: '2-digit', second: '2-digit' };
</script>

<template>
  <div v-if="hasSection" class="watch-zones-panel" id="watch-zones-panel">
    <div v-if="storageWarning" class="watch-zone-warning" role="status">
      {{ storageWarning }}
      <UiButton v-if="wz.storageStatus !== 'conflict'" variant="action" size="compact" @click="act('retryWatchZoneSave')">{{ t('Retry') }}</UiButton>
    </div>
    <div v-if="editorId" class="watch-zone-editor" id="watch-zone-editor">
      <div class="watch-zone-header">
        <span class="watch-zone-title">{{ t('Configure Watch Zone') }}</span>
        <UiCloseButton glyph="icon" :label="t('Close Watch Zone editor')" @click="act('closeWatchZoneEditor')" />
      </div>
      <label class="watch-zone-field">
        <span>{{ t('Zone name') }}</span>
        <input type="text" v-model="zoneName" maxlength="120" autocomplete="off" />
      </label>
      <div v-for="(rule, idx) in draftRules" :key="idx" class="watch-zone-rule-fields">
        <div class="watch-zone-header">
          <label class="watch-zone-field">
            <span>{{ t('Trigger type') }}</span>
            <UiSelect :model-value="rule.kind" @update:model-value="draftRules[idx] = draft($event)">
              <option value="fire">{{ t('Active Fire (FRP threshold)') }}</option>
              <option value="earthquake">{{ t('Earthquake (magnitude)') }}</option>
              <option value="aircraft">{{ t('Flights') }}</option>
              <option value="vessel">{{ t('Vessels') }}</option>
              <option value="news">{{ t('News (keywords)') }}</option>
            </UiSelect>
          </label>
          <UiCloseButton v-if="draftRules.length > 1" glyph="icon" :label="t('Remove rule')" @click="draftRules.splice(idx, 1)" />
        </div>
        <template v-if="rule.kind === 'fire'">
          <label class="watch-zone-field">
            <span>{{ t('Min FRP (MW)') }}</span>
            <input type="number" min="0" step="any" required v-model="rule.minFrpMw" />
          </label>
          <label class="watch-zone-field">
            <span>{{ t('Confidence') }}</span>
            <UiSelect v-model="rule.minConfidence">
              <option value="">{{ t('Any confidence') }}</option>
              <option value="low">{{ t('Low+') }}</option>
              <option value="nominal">{{ t('Nominal+') }}</option>
              <option value="high">{{ t('High only') }}</option>
            </UiSelect>
          </label>
        </template>
        <template v-else-if="rule.kind === 'earthquake'">
          <label class="watch-zone-field">
            <span>{{ t('Min magnitude (e.g. 4.5)') }}</span>
            <input type="number" min="0" max="10" step="any" required v-model="rule.minMagnitude" />
          </label>
          <label class="watch-zone-field">
            <span>{{ t('Max depth km (optional)') }}</span>
            <input type="number" min="0" step="any" v-model="rule.maxDepthKm" />
          </label>
        </template>
        <template v-else-if="rule.kind === 'aircraft' || rule.kind === 'vessel'">
          <label class="watch-zone-field">
            <span>{{ rule.kind === 'aircraft' ? t('Callsign') : t('MMSI') }}</span>
            <input type="text" v-model.trim="rule.identifier" :maxlength="rule.kind === 'aircraft' ? 16 : 9" :pattern="rule.kind === 'vessel' ? '[0-9]{9}' : undefined" />
          </label>
          <label class="watch-zone-field">
            <span>{{ rule.kind === 'aircraft' ? t('Type') : t('Class') }}</span>
            <input type="text" maxlength="48" v-model.trim="rule.category" />
          </label>
        </template>
        <template v-else>
          <label class="watch-zone-field">
            <span>{{ t('Keywords (comma-separated)') }}</span>
            <input type="text" v-model="rule.keywords" />
          </label>
          <span v-if="!parseKeywords(rule.keywords).length">{{ t('Any geotagged news') }}</span>
          <UiCheckbox class="watch-zone-check" v-model="rule.matchAll">
            <span>{{ t('Match all keywords') }}</span>
          </UiCheckbox>
        </template>
      </div>
      <div class="watch-zone-actions">
        <UiButton class="watch-zone-btn" @click="draftRules.push(draft('fire'))">{{ t('Add rule') }}</UiButton>
        <UiButton class="watch-zone-btn primary" :disabled="!canSave" @click="saveZone">{{ t('Save Watch Zone') }}</UiButton>
      </div>
    </div>

    <div v-if="zones.length" class="watch-zone-list" id="watch-zone-list">
      <div class="watch-zone-header">
        <span class="watch-zone-title">{{ t('Watch Zones') }} ({{ zones.length }})</span>
        <UiButton class="geo-import-action" :label="t('Evaluate Watch Zones now')" @click="act('evaluateWatchZones')">
          <UiIcon name="refresh" :size="null" />
        </UiButton>
      </div>
      <div>{{ t('Watch Zones use enabled live layers in this tab.') }}</div>
      <div v-if="sourceWarnings.length" role="status" class="watch-zone-warning">
        <div v-for="warning in sourceWarnings" :key="warning">{{ warning }}</div>
      </div>
      <ul>
        <li v-for="zone in zones" :key="zone.id" class="watch-zone-row" :class="{ paused: !zone.enabled }">
          <span class="watch-zone-dot" :style="{ background: DRAW_COLOR_CSS[zone.color] || DRAW_COLOR_CSS.amber }" />
          <div class="watch-zone-meta">
            <span class="watch-zone-name">{{ zone.name }}</span>
            <span class="watch-zone-rules">{{ zone.rules.map(formatWatchRuleSummary).join(' · ') }}</span>
          </div>
          <UiButton class="geo-import-action" :label="zone.enabled ? t('Pause Watch Zone') : t('Resume Watch Zone')" @click="act('toggleWatchZone', zone.id)">
            <UiIcon :name="zone.enabled ? 'notifications_active' : 'play_arrow'" :size="null" />
          </UiButton>
          <UiButton class="geo-import-action" :label="t('Edit Watch Zone')" @click="act('openWatchZoneEditor', zone.id)">
            <UiIcon name="tune" :size="null" />
          </UiButton>
          <UiButton class="geo-import-action" :label="t('Fly to Watch Zone')" @click="act('flyToWatchZone', zone.id)">
            <UiIcon name="my_location" :size="null" />
          </UiButton>
          <UiCloseButton class="geo-import-action" glyph="icon" :label="t('Delete Watch Zone')" @click="act('removeWatchZone', zone.id)" />
        </li>
      </ul>
    </div>

    <div v-if="events.length" class="watch-zone-events" id="watch-zone-events">
      <div class="watch-zone-header">
        <span class="watch-zone-title">{{ t('Watch Alerts') }} ({{ unreadCount }})</span>
        <UiButton class="geo-import-action" :label="t('Clear Watch Alerts')" @click="act('clearWatchEvents')">
          <UiIcon name="delete_sweep" :size="null" />
        </UiButton>
      </div>
      <ul>
        <li v-for="ev in events" :key="ev.id" class="watch-event-row" :class="{ unread: !ev.acknowledged }">
          <div class="watch-zone-meta">
            <span class="watch-event-label">{{ ev.subject ? formatWatchEntity(ev.ruleKind, ev.subject) : ev.entityLabel }}</span>
            <span class="watch-event-sub">{{ ev.zoneName }} · {{ ev.rule ? formatWatchRuleSummary(ev.rule) : ev.ruleSummary }} · {{ formatDate(ev.triggeredAt, timeOptions) }}</span>
          </div>
          <UiButton v-if="!ev.acknowledged" class="geo-import-action" :label="t('Acknowledge alert')" @click="act('acknowledgeWatchEvent', ev.id)">
            <UiIcon name="check" :size="null" />
          </UiButton>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.watch-zones-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 11px;
}
.watch-zone-editor,
.watch-zone-list,
.watch-zone-events {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.watch-zone-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.watch-zone-title {
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  opacity: 0.85;
}
.watch-zone-field,
.watch-zone-rule-fields {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.watch-zone-field input,
.watch-zone-field select,
.watch-zone-rule-fields input[type='text'],
.watch-zone-rule-fields input[type='number'],
.watch-zone-rule-fields select {
  width: 100%;
  padding: 4px 6px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(0, 0, 0, 0.35);
  color: inherit;
  font-size: 11px;
}
.watch-zone-check {
  display: flex;
  align-items: center;
  gap: 6px;
}
.watch-zone-actions {
  display: flex;
  gap: 6px;
}
.watch-zone-btn {
  flex: 1;
  min-width: 0;
  white-space: normal;
  padding: 4px 8px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(255, 255, 255, 0.06);
  color: inherit;
  cursor: pointer;
}
.watch-zone-btn.primary {
  background: rgba(245, 158, 11, 0.24);
  border-color: rgba(245, 158, 11, 0.55);
}
.watch-zone-list ul,
.watch-zone-events ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.watch-zone-row,
.watch-event-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.04);
}
.watch-zones-panel .geo-import-action {
  overflow: hidden;
}
.watch-zone-row.paused {
  opacity: 0.8;
}
.watch-event-row.unread {
  border-left: 2px solid #f59e0b;
}
.watch-zone-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.watch-zone-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}
.watch-zone-name,
.watch-event-label {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.watch-zone-rules,
.watch-event-sub {
  font-size: 10px;
  opacity: 0.72;
  overflow-wrap: anywhere;
}
.watch-zone-warning {
  color: #fbbf24;
  line-height: 1.45;
}
.watch-zone-rule-fields {
  border-inline-start: 2px solid rgba(245, 158, 11, 0.55);
  padding-inline-start: 8px;
  gap: 6px;
}
.watch-zone-field {
  min-width: 0;
  flex: 1;
}
.watch-zone-field input,
.watch-zone-field select {
  box-sizing: border-box;
  min-width: 0;
}
.watch-zone-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.watch-zone-events ul {
  max-height: 16rem;
  overflow-y: auto;
}
</style>
