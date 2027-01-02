<script setup>
import {t} from '../../i18n/index.js';
import UiSlider from '../kit/UiSlider.js';
import {ref,onBeforeUnmount,watch} from 'vue';
import {worldClock} from '../../time/worldClock.js';
import UiButton from '../kit/UiButton.vue';
const props=defineProps({items:Array,write:Boolean,busy:Boolean,readFrames:Function});
const emit=defineEmits(['change']);
const frames=ref([]),error=ref(''),cursor=ref({});
let revision=0;
async function read(event){
 const file=event.target.files[0],version=++revision;
 frames.value=[];error.value='';
 if(!file)return;
 try{
  if(file.size>240000)throw Error();
  const data=JSON.parse(await file.text());
  if(version!==revision)return;
  if(!Array.isArray(data)||!data.length||data.some(f=>!Number.isSafeInteger(f?.timestampMs)||f.timestampMs<0||f.timestampMs>8640000000000000))throw Error();
  frames.value=data.sort((a,b)=>a.timestampMs-b.timestampMs);
 }catch{if(version===revision)error.value=t('Invalid JSON')+' · 240 KB'}
}
function createFields(){
 const startEpochMs=frames.value[0]?.timestampMs??Date.now()-3600000;
 const endEpochMs=Math.max(startEpochMs+1,frames.value.at(-1)?.timestampMs??Date.now());
 return {startEpochMs,endEpochMs,frames:frames.value};
}
function at(row){return cursor.value[row.id]??row.payload.cursorEpochMs}
const active=ref(null),shown=ref(null),buffered=ref(0);
let cancel;
function release(){
 cancel?.();cancel=null;active.value=null;shown.value=null;buffered.value=0;
}
function seek(row,ms,play=false){
 release();
 error.value='';
 const control=new AbortController(),key='incident:'+row.id;
 const bp=row.payload.backpressure;
 const queue=[];
 let anchor=ms,offset=0,loading=false;
 worldClock.pause();worldClock.seek(ms);
 active.value=row.id;cursor.value[row.id]=ms;
 async function fill(){
  if(loading||offset===null||queue.length>=bp.highWaterMark)return;
  loading=true;
  const resume=queue.length?null:worldClock.wait(key);
  try{
   const data=await props.readFrames(row,anchor,offset,Math.min(200,bp.highWaterMark-queue.length),control.signal);
   if(control.signal.aborted)return;
   queue.push(...data.items);offset=data.next;
   if(play)worldClock.gate(key,data.nextTime??row.payload.endEpochMs);
   show(worldClock.now());
  }catch{
   if(!control.signal.aborted){error.value=t('LOAD FAILED');if(play)worldClock.pause();release()}
  }finally{loading=false;resume?.()}
 }
 function show(time){
  let consumed=0;
  for(const frame of queue){if(frame.timestampMs>time)break;shown.value=frame;consumed++}
  queue.splice(0,consumed);buffered.value=queue.length;
 }
 const off=worldClock.subscribe(({timeMs,live})=>{
  if(live||timeMs<anchor||timeMs>row.payload.endEpochMs){release();return}
  cursor.value[row.id]=Math.floor(timeMs);show(timeMs);
  if(offset===null&&timeMs>=row.payload.endEpochMs&&play){release();worldClock.pause();return}
  if(queue.length<=bp.lowWaterMark)void fill();
 });
 cancel=()=>{off();control.abort();worldClock.gate(key,null)};
 void fill();
 if(play)worldClock.play({rate:row.payload.playbackRate,continuous:true});
}
watch(()=>props.items,()=>{release();cursor.value={}});
onBeforeUnmount(release);
defineExpose({createFields});
</script>
<template><fieldset><legend>{{ t('History') }} · {{ t('Time') }}</legend>
<label v-if="write">{{ t('Import') }} <input type="file" accept=".json" @change="read" /></label>
<p v-if="error" role="alert">{{ error }}</p>
<div v-for="row in items" :key="row.id">
<label>{{ row.title }} · {{ new Date(at(row)).toISOString() }}<UiSlider :min="row.payload.startEpochMs" :max="row.payload.endEpochMs" :step="1" :model-value="at(row)" @update:model-value="seek(row,$event)" /></label>
<small>{{ t('History') }} · {{ row.payload.frameCount }} · {{ t('Capacity') }} {{ active===row.id?buffered:0 }}/{{ row.payload.backpressure.highWaterMark }}</small>
<output v-if="active===row.id && shown">{{ shown.entityId }} · {{ shown.lat }}, {{ shown.lon }} · {{ shown.alt }} m</output>
<UiButton variant="action" @click="seek(row,at(row),true)">{{ t('Play') }}</UiButton>
<UiButton variant="action" @click="worldClock.pause()">{{ t('Pause') }}</UiButton>
<UiButton v-if="write" variant="action" :disabled="busy" @click="emit('change',row,{cursorEpochMs:at(row)})">{{ t('Save') }}</UiButton>
<UiButton variant="action" @click="worldClock.goLive()">{{ t('Live') }}</UiButton>
</div></fieldset></template>
<style scoped>
fieldset{min-width:0;border-radius:6px;border:1px solid #375169;padding:10px;margin:10px 0}
label{display:block;font-size:13px;margin:6px 0}
input,textarea{display:block;box-sizing:border-box;width:100%;background:#122333;color:inherit;border:1px solid #476078;border-radius:6px;padding:7px}
</style>
