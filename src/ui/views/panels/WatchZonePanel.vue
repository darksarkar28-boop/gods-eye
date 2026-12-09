<script setup>
import { storeToRefs } from 'pinia';
import { computed, ref, watch } from 'vue';
import { t } from '../../../i18n/index.js';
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

const editingMark = computed(() => {
  if (!editingMarkId.value) return null;
  return (draw.value?.marks ?? []).find((m) => m.id === editingMarkId.value) ?? null;
});

const existingZone = computed(() => {
  if (!editingMarkId.value) return null;
  return zones.value.find((z) => z.markId === editingMarkId.value) ?? null;
});

const hasSection = computed(
  () =>
    Boolean(editingMarkId.value) ||
    zones.value.length !== 0 ||
    events.value.length !== 0,
);

// Editor form state
const zoneName = ref('');
const ruleKind = ref('fire');
const minFrpMw = ref('50');
const minConfidence = ref('nominal');
const minMagnitude = ref('4.0');
const maxDepthKm = ref('');
const newsKeywords = ref('');
const newsMatchAll = ref(false);
const draftRules = ref([]);

function resetRuleFields() {
  minFrpMw.value = '50';
  minConfidence.value = 'nominal';
  minMagnitude.value = '4.0';
  maxDepthKm.value = '';
  newsKeywords.value = '';
  newsMatchAll.value = false;
}

watch(
  editingMarkId,
  (id) => {
    if (!id) return;
    const zone = existingZone.value;
    zoneName.value = zone?.name || editingMark.value?.title || t('Watch Zone');
    draftRules.value = zone?.rules ? zone.rules.map((r) => ({ ...r })) : [];
    resetRuleFields();
  },
  { immediate: true },
);

function buildCurrentRule() {
  const kind = ruleKind.value;
  if (kind === 'fire') {
    return {
      kind,
      minFrpMw: Number(minFrpMw.value) || 0,
      minConfidence: minConfidence.value,
    };
  }
  if (kind === 'earthquake') {
    return {
      kind,
      minMagnitude: minMagnitude.value === '' ? 2.5 : Number(minMagnitude.value),
      maxDepthKm: maxDepthKm.value === '' ? null : Number(maxDepthKm.value),
    };
  }
  return {
    kind: 'news',
    keywords: newsKeywords.value,
    matchAll: newsMatchAll.value,
  };
}

function addDraftRule() {
  draftRules.value = [...draftRules.value, buildCurrentRule()];
  resetRuleFields();
}

function removeDraftRule(index) {
  draftRules.value = draftRules.value.filter((_, i) => i !== index);
}

function saveZone() {
  if (!editingMarkId.value) return;
  const rules =
    draftRules.value.length !== 0 ? draftRules.value : [buildCurrentRule()];
  act('saveWatchZone', {
    id: existingZone.value?.id,
    markId: editingMarkId.value,
    name: zoneName.value.trim() || editingMark.value?.title || t('Watch Zone'),
    color: editingMark.value?.color || 'amber',
    rules,
  });
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}
</script>

<template>
  <div v-if="hasSection" class="watch-zones-panel" id="watch-zones-panel">
    <div v-if="editingMarkId" class="watch-zone-editor" id="watch-zone-editor">
      <div class="watch-zone-header">
        <span class="watch-zone-title">{{ t('Configure Watch Zone') }}</span>
        <UiCloseButton glyph="icon" :label="t('Close Watch Zone editor')" @click="act('closeWatchZoneEditor')" />
      </div>
      <label class="watch-zone-field">
        <span>{{ t('Zone name') }}</span>
        <input type="text" v-model="zoneName" maxlength="120" autocomplete="off" />
      </label>
      <label class="watch-zone-field">
        <span>{{ t('Trigger type') }}</span>
        <UiSelect v-model="ruleKind">
          <option value="fire">{{ t('Active Fire (FRP threshold)') }}</option>
          <option value="earthquake">{{ t('Earthquake (magnitude)') }}</option>
          <option value="news">{{ t('News (keywords)') }}</option>
        </UiSelect>
      </label>

      <div v-if="ruleKind === 'fire'" class="watch-zone-rule-fields">
        <input type="number" min="0" step="5" v-model="minFrpMw" :placeholder="t('Min FRP (MW)')" />
        <UiSelect v-model="minConfidence" :aria-label="t('Confidence')">
          <option value="">{{ t('Any confidence') }}</option>
          <option value="low">{{ t('Low+') }}</option>
          <option value="nominal">{{ t('Nominal+') }}</option>
          <option value="high">{{ t('High only') }}</option>
        </UiSelect>
      </div>

      <div v-else-if="ruleKind === 'earthquake'" class="watch-zone-rule-fields">
        <input type="number" min="0" max="10" step="0.1" v-model="minMagnitude" :placeholder="t('Min magnitude (e.g. 4.5)')" />
        <input type="number" min="0" step="5" v-model="maxDepthKm" :placeholder="t('Max depth km (optional)')" />
      </div>

      <div v-else class="watch-zone-rule-fields">
        <input type="text" v-model="newsKeywords" :placeholder="t('Keywords (comma-separated)')" />
        <UiCheckbox class="watch-zone-check" v-model="newsMatchAll">
          <span>{{ t('Match all keywords') }}</span>
        </UiCheckbox>
      </div>

      <div class="watch-zone-actions">
        <UiButton class="watch-zone-btn" @click="addDraftRule">{{ t('Add rule') }}</UiButton>
        <UiButton class="watch-zone-btn primary" @click="saveZone">{{ t('Save Watch Zone') }}</UiButton>
      </div>

      <ul v-if="draftRules.length" class="watch-zone-draft-rules">
        <li v-for="(rule, idx) in draftRules" :key="idx">
          <span>{{ rule.summary || rule.kind }}</span>
          <UiCloseButton glyph="icon" :label="t('Remove rule')" @click="removeDraftRule(idx)" />
        </li>
      </ul>
    </div>

    <div v-if="zones.length" class="watch-zone-list" id="watch-zone-list">
      <div class="watch-zone-header">
        <span class="watch-zone-title">{{ t('Watch Zones') }} ({{ zones.length }})</span>
        <UiButton class="geo-import-action" :label="t('Evaluate Watch Zones now')" @click="act('evaluateWatchZones')">
          <UiIcon name="refresh" :size="null" />
        </UiButton>
      </div>
      <ul>
        <li v-for="zone in zones" :key="zone.id" class="watch-zone-row" :class="{ paused: !zone.enabled }">
          <span class="watch-zone-dot" :style="{ background: DRAW_COLOR_CSS[zone.color] || DRAW_COLOR_CSS.amber }" />
          <div class="watch-zone-meta">
            <span class="watch-zone-name">{{ zone.name }}</span>
            <span class="watch-zone-rules">{{ zone.rules.map((r) => r.summary).join(' · ') }}</span>
          </div>
          <UiButton class="geo-import-action" :label="zone.enabled ? t('Pause Watch Zone') : t('Resume Watch Zone')" @click="act('toggleWatchZone', zone.id)">
            <UiIcon :name="zone.enabled ? 'notifications_active' : 'notifications_off'" :size="null" />
          </UiButton>
          <UiButton v-if="zone.markId" class="geo-import-action" :label="t('Edit Watch Zone')" @click="act('openWatchZoneEditor', zone.markId)">
            <UiIcon name="tune" :size="null" />
          </UiButton>
          <UiButton v-if="zone.markId" class="geo-import-action" :label="t('Fly to Watch Zone')" @click="act('flyToWatchZone', zone.id)">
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
        <li v-for="ev in events.slice(0, 10)" :key="ev.id" class="watch-event-row" :class="{ unread: !ev.acknowledged }">
          <div class="watch-zone-meta">
            <span class="watch-event-label">{{ ev.entityLabel }}</span>
            <span class="watch-event-sub">{{ ev.zoneName }} · {{ ev.ruleSummary }} · {{ formatTime(ev.triggeredAt) }}</span>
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
.watch-zone-draft-rules,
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
.watch-event-row,
.watch-zone-draft-rules li {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.04);
}
.watch-zone-row.paused {
  opacity: 0.55;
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
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
