<script setup>
import {ref,onMounted,onBeforeUnmount,watch} from 'vue';
import {t} from '../../i18n/index.js';
import {workspaceGlobe} from '../stores/globeWorkspace.js';
import {boundsFromDrawing,createVolumeIndex} from '../stores/volumeIndex.js';
import UiButton from '../kit/UiButton.vue';
const props=defineProps({items:Array,write:Boolean,busy:Boolean});
const lat=ref(0),lon=ref(0),radius=ref(10000),floor=ref(0),ceiling=ref(10000),events=ref([]),count=ref(0),box=ref(null);
let detach,last,scan=createVolumeIndex(props.items);
function center(){
 const p=workspaceGlobe()?.centre();
 box.value=null;
 if(p){lat.value=Number(p.lat.toFixed(5));lon.value=Number(p.lon.toFixed(5))}
}
function useDrawing(){
 const a=workspaceGlobe()?.annotations;
 const id=a?.getSelectedId?.();
 const marks=a?.list?.()??[];
 box.value=boundsFromDrawing(marks.find(m=>m.id===id))??marks.slice().reverse().map(boundsFromDrawing).find(Boolean)??null;
}
function createFields(){
 return {...(box.value??{shape:'cylinder',centerLat:lat.value,centerLon:lon.value,radiusMeters:radius.value}),minAltMeters:floor.value,maxAltMeters:ceiling.value};
}
function evaluate(force=false){
 const layer=workspaceGlobe()?.dataManager.layers.get('flights');
 if(!layer?.enabled){count.value=0;last=null;return}
 const revision=layer.module?.getStats?.().lastUpdate;
 if(!force&&(!revision||revision===last))return;
 last=revision;
 const tracks=layer.module?.getAnalystRecords?.(100000)??[];
 count.value=tracks.length;
 for(const {track,row,entered} of scan(tracks)){
  events.value.unshift(row.title+' · '+(track.callsign||track.icao24)+(entered?' → '+t('Area'):' ← '+t('Area')));
  if(events.value.length>20)events.value.pop();
 }
}
watch(()=>props.items,rows=>{scan=createVolumeIndex(rows);events.value=[];evaluate(true)});
onMounted(()=>{center();evaluate(true);detach=workspaceGlobe()?.frame?.on('postRender',()=>evaluate())});
onBeforeUnmount(()=>detach?.());
defineExpose({createFields});
</script>
<template><fieldset><legend>{{ t('Watch Zone') }} · {{ count }} {{ t('aircraft') }}</legend>
<div v-if="write">
<UiButton variant="action" @click="center">{{ t('Camera') }}</UiButton>
<UiButton variant="action" @click="useDrawing">{{ t('Draw') }} · {{ t('Area') }}</UiButton>
<output v-if="box">{{ t('Coordinates') }} · {{ box.minLat }}, {{ box.minLon }} → {{ box.maxLat }}, {{ box.maxLon }}</output>
<div v-else>
<label>{{ t('Coordinates') }} φ <input type="number" v-model.number="lat" min="-90" max="90" step="any"/></label>
<label>{{ t('Coordinates') }} λ <input type="number" v-model.number="lon" min="-180" max="180" step="any"/></label>
<label>{{ t('Radius') }} (m) <input type="number" v-model.number="radius" min="1"/></label>
</div>
<label>{{ t('Floor') }} (m) <input type="number" v-model.number="floor"/></label>
<label>{{ t('Ceiling') }} (m) <input type="number" v-model.number="ceiling"/></label>
</div>
<UiButton variant="action" @click="evaluate(true)">{{ t('Refresh') }}</UiButton>
<ul aria-live="polite"><li v-for="(message,i) in events" :key="i">{{ message }}</li></ul></fieldset></template>
<style scoped>
fieldset{min-width:0;border-radius:6px;border:1px solid #375169;padding:10px;margin:10px 0}
label{display:block;font-size:13px;margin:6px 0}
input,textarea{display:block;box-sizing:border-box;width:100%;background:#122333;color:inherit;border:1px solid #476078;border-radius:6px;padding:7px}
</style>
