<script setup>
import {computed, onBeforeUnmount, ref} from 'vue';
import {t} from '../../i18n/index.js';
import SituationRoomView from './SituationRoomView.vue';
import VolumeRuleView from './VolumeRuleView.vue';
import PlaybackCursorView from './PlaybackCursorView.vue';
import GnssHeatmapView from './GnssHeatmapView.vue';
import UiSelect from '../kit/UiSelect.js';
import UiButton from '../kit/UiButton.vue';

const root='/api/v2/gods_eye';
const open=ref(false), key=ref(''), slug=ref(''), features=ref([]), busy=ref(false), failure=ref('');
const page=ref(null), title=ref(''), editing=ref(null), removing=ref(null);
const write=ref(false), remove=ref(false);
const titleLength=computed(()=>Array.from(title.value.trim()).length);
const validTitle=computed(()=>titleLength.value>=3 && titleLength.value<=160);
const choices=computed(()=>features.value.map(f=>({value:f.slug,label:f.featureId+' · '+f.label})));
const gnss=computed(()=>slug.value==='gps-gnss-spoofing-jamming-heatmap');
const domainForm=ref(null);
const playback=computed(()=>slug.value==='4d-temporal-incident-playback-scrubber');
const currentFeature=computed(()=>slug.value==='r11-collaborative-crdt-situation-rooms');
const volume=computed(()=>slug.value==='3d-volumetric-geofence-alert-rules');
const domainActive=computed(()=>playback.value||volume.value||currentFeature.value);
function changeDomain(row,patch){return mutate('PATCH',row,{...patch,version:row.version})}
const resource=computed(()=>'/'+slug.value+(gnss.value||domainActive.value?'':'/control'));
const polygons=ref([]);
async function readFrames(row,from,offset,limit,signal){
 const headers=key.value.trim()?{'x-api-key':key.value.trim()}:{};
 const query=new URLSearchParams({version:row.version,from,offset,limit});
 const response=await fetch(root+resource.value+'/'+row.id+'/frames?'+query,{headers,signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),credentials:'same-origin',cache:'no-store',redirect:'error'});
 if(!response.ok)throw Error(String(response.status));
 return response.json();
}
async function subscribeRoom(row,signal,onUpdate){
 const headers=key.value.trim()?{'x-api-key':key.value.trim()}:{};
 const result=await fetch(root+resource.value+'/'+row.id+'/events',{headers,signal,redirect:'error',credentials:'same-origin',cache:'no-store'});
 if(!result.ok)throw Error(String(result.status));
 let pending='';
 for await(const chunk of result.body.pipeThrough(new TextDecoderStream())){
   pending+=chunk;
   const lines=pending.split('\n\n');pending=lines.pop();
   for(const line of lines){
    if(!line.startsWith('data: '))continue;
    const event=JSON.parse(line.slice(6));
    onUpdate(event);
    if(event.revoked){page.value=null;clearForm();return}
    if(event.changed&&!busy.value)await run(send=>list(send,page.value.offset));
   }
 }
}
function report(sample){
 return run(async send=>{
  await send(resource.value+'/samples','POST',sample);
  await list(send,page.value.offset);
 });
}
let active=null;
let pending=null;

function clearForm(){
 title.value=''; editing.value=null; removing.value=null;
}

function reset(){
 active?.abort(); active=null; busy.value=false;
 polygons.value=[]; page.value=null; features.value=[]; slug.value=''; failure.value=''; pending=null;
 write.value=false; remove.value=false; clearForm();
}
function close(){
 reset(); key.value=''; open.value=false;
}
onBeforeUnmount(close);

async function run(task){
 if(busy.value)return;
 const signal=new AbortController();
 active=signal; busy.value=true; failure.value='';
 const send=async(path,method='GET',body)=>{
  const headers={};
  if(key.value.trim())headers['x-api-key']=key.value.trim();
  if(body){
   const identity=JSON.stringify([path,method,body]);
   if(pending?.identity!==identity)pending={identity,key:crypto.randomUUID()};
   headers['content-type']='application/json';
   headers['idempotency-key']=pending.key;
  }
  const requestSignal=AbortSignal.any([signal.signal,AbortSignal.timeout(15000)]);
  const response=await fetch(root+path,{method,headers,body:body?JSON.stringify(body):undefined,credentials:'same-origin',redirect:'error',cache:'no-store',signal:requestSignal});
  if(!response.ok)throw Object.assign(new Error(),{status:response.status});
  const result=await response.json();
  requestSignal.throwIfAborted();
  if(body)pending=null;
  return result;
 };
 try{await task(send);}
 catch(error){
  if(active!==signal)return;
  if([401,403].includes(error.status)){page.value=null;features.value=[];clearForm();pending=null;}
  failure.value=error.status===409?t('Record changed. Refresh before editing.'):error.status===401?t('KEY REJECTED'):t('Error: {message}',{message:error.status?'HTTP '+error.status:t('LOAD FAILED')});
 }finally{if(active===signal){active=null;busy.value=false;}}
}
async function list(send,offset=0){
 const next=await send(resource.value+'?limit=10&offset='+offset);
 if(!next.items.length && offset>0)return list(send,0);
 polygons.value=gnss.value?(await send(resource.value+'/heatmap')).features:[];
 page.value=next;
}
function refresh(offset=0){
 return run(async send=>{
  const info=await send('/control');
  features.value=info.features;write.value=info.canWrite;remove.value=info.canDelete;
  if(!slug.value)slug.value=info.features[0].slug;
  await list(send,offset);
  clearForm();
 });
}
function select(value){
 if(busy.value)return;
 slug.value=value; page.value=null;clearForm();pending=null;
 return run(send=>list(send));
}
function mutate(method,record,data){
 return run(async send=>{
   const offset=page.value.offset;
   await send(resource.value+(record?'/'+record.id:''),method,data);
   clearForm();if(!currentFeature.value||method!=="PATCH")page.value=null;
   await list(send,method==='POST'?0:offset);
 });
}
function save(){
 if(!validTitle.value)return;
 const row=editing.value;
 return mutate(row?'PATCH':'POST',row,row?{title:title.value,version:row.version}:{title:title.value,...domainForm.value?.createFields()});
}
</script>

<template>
 <section class="control-panel" data-testid="prod-control-plane" @keydown.esc.stop="close" @keydown.stop>
  <UiButton v-if="!open" id="prod-toggle" variant="action" @click="open=true">{{ t('Workspace controls') }}</UiButton>
  <div v-else class="drawer" role="region" :aria-label="t('Workspace controls')">
   <header><strong>{{ t('Workspace controls') }}</strong><UiButton id="prod-close" variant="action" @click="close">{{ t('Close') }}</UiButton></header>
   <form @submit.prevent="refresh()">
    <input id="prod-key" type="password" autocomplete="off" v-model="key" :placeholder="t('KEY')" :aria-label="t('KEY')" @input="reset" />
    <UiButton id="prod-load" variant="primary" type="submit" :disabled="busy">{{ page?t('Refresh'):t('Load') }}</UiButton>
   </form>
   <UiSelect v-if="features.length" id="prod-feature" :model-value="slug" :options="choices" :disabled="busy" :aria-label="t('feature')" @update:model-value="select" />
   <p v-if="busy" role="status">{{ t('Loading') }}</p>
   <p v-if="failure" role="alert">{{ failure }}</p>
   <template v-if="page">
    <PlaybackCursorView :read-frames="readFrames" v-if="playback" ref="domainForm" :items="page.items" :busy="busy" :write="write" @change="changeDomain" />
    <SituationRoomView :subscribe-room="subscribeRoom" v-if="currentFeature" ref="domainForm" :items="page.items" :busy="busy" :write="write" @change="changeDomain" />
    <VolumeRuleView v-if="volume" ref="domainForm" :items="page.items" :busy="busy" :write="write" @change="changeDomain" />
    <GnssHeatmapView v-if="gnss" :features="polygons" :items="page.items" :busy="busy" :write="write" @report="report" @refresh="refresh(page.offset)" />
    <p v-else role="status">{{ t('{total} records · {writes} changes',{total:page.total,writes:page.writes}) }}</p>
    <form v-if="write" @submit.prevent="save">
     <input id="prod-title" :aria-label="t('Notes')" :placeholder="t('Notes')" v-model.trim="title" required maxlength="320" :aria-invalid="title.length>0&&!validTitle" :disabled="busy"/>
     <UiButton id="prod-save" type="submit" variant="primary" :disabled="busy||!validTitle">{{ editing?t('Save'):t('ADD') }}</UiButton>
     <UiButton v-if="editing" type="button" variant="action" :disabled="busy" @click="clearForm">{{ t('Cancel') }}</UiButton>
    </form>
    <p v-if="!page.total">{{ t('none yet') }}</p>
    <article v-for="row of page.items" :key="row.id" :data-status="row.status">
     <strong>{{ row.title }}</strong>
     <small>{{ row.status==='active'?t('Active'):t('Paused') }} · {{ row.version }}</small>
     <div v-if="removing===row.id" class="actions">
      <UiButton variant="action" class="confirm-remove" tone="danger" :disabled="busy" @click="mutate('DELETE',row,{version:row.version})">{{ t('DELETE') }}</UiButton>
      <UiButton variant="action" :disabled="busy" @click="removing=null">{{ t('Cancel') }}</UiButton>
     </div>
     <div v-else class="actions">
      <UiButton v-if="write" class="edit" variant="action" :disabled="busy" @click="clearForm(); editing=row; title=row.title">{{ t('EDIT DETAILS') }}</UiButton>
      <UiButton v-if="write" variant="action" class="toggle" :disabled="busy" @click="mutate('PATCH',row,{status:row.status==='active'?'paused':'active',version:row.version})">{{ row.status==='active'?t('DISABLE'):t('ENABLE') }}</UiButton>
      <UiButton v-if="remove" class="remove" variant="action" :disabled="busy" @click="removing=row.id">{{ t('Remove') }}</UiButton>
     </div>
    </article>
    <footer v-if="page.total>10">
     <UiButton variant="action" :disabled="busy||!page.offset" @click="refresh(page.offset-10)">{{ t('Previous') }}</UiButton>
     <UiButton variant="action" :disabled="busy||page.offset+10>=page.total" @click="refresh(page.offset+10)">{{ t('Next') }}</UiButton>
    </footer>
   </template>
  </div>
 </section>
</template>

<style scoped>
.control-panel{position:fixed;inset-inline-end:16px;bottom:86px;z-index:1100;pointer-events:auto;color:#e2f1f7;font:14px/1.45 system-ui,sans-serif}
.drawer{background:#0c1722;border:1px solid #375169;border-radius:14px;box-shadow:0 16px 50px #0008;width:min(380px,calc(100vw - 32px));max-height:calc(100dvh - 115px);overflow:auto;padding:16px;box-sizing:border-box}
header,form,footer,.actions{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:8px 0;flex-wrap:wrap}
input,select{padding:9px;background:#122333;color:inherit;border:1px solid #476078;border-radius:6px;min-width:0;box-sizing:border-box}
select{width:100%}
input{flex:1}
article{padding:12px 0;border-top:1px solid #324557;overflow-wrap:anywhere}
small{display:block;color:#9ccadd}
[role=alert]{color:#ffc097}
</style>
