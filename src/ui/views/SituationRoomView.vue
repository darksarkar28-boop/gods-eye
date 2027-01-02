<script setup>
import {t} from '../../i18n/index.js';
import {ref,onBeforeUnmount} from 'vue';
import UiButton from '../kit/UiButton.vue';
const props=defineProps({items:Array,write:Boolean,busy:Boolean,subscribeRoom:Function});
const active=ref(''),online=ref(0),failure=ref(false);
let controller;
function leave(){
 controller?.abort();controller=null;active.value='';online.value=0;
}
async function join(row){
 leave();failure.value=false;
 const session=new AbortController();
 controller=session;active.value=row.id;
 try{
  await props.subscribeRoom(row,session.signal,event=>{
   if(!session.signal.aborted)online.value=event.online??0;
  });
 }catch{if(!session.signal.aborted)failure.value=true}
 finally{if(session===controller)leave()}
}
onBeforeUnmount(leave);
const noteId=()=>crypto.randomUUID();
const emit=defineEmits(['change']);
const briefing=ref(''),members=ref(''),notes=ref({});
function createFields(){
 return {briefingText:briefing.value.trim(),participants:members.value.split(',').map(x=>x.trim()).filter(Boolean)};
}
function edit(row,key,value){
 const operation={op:value?'add':'remove',key,timestampMs:Date.now()};
 if(value)operation.value=value;
 emit('change',row,{crdtOps:[operation]});
}
defineExpose({createFields});
</script>
<template><fieldset><legend>{{ t('Live room') }}</legend>
<div v-if="write">
<label>{{ t('Notes') }} <textarea v-model="briefing" maxlength="8192" /></label>
<label>{{ t('Share') }} · {{ t('KEY') }} <input v-model="members" /></label>
</div>
<p v-if="failure" role="alert">{{ t('LOAD FAILED') }}</p>
<section v-for="row in items" :key="row.id">
<strong>{{ row.title }}</strong><p>{{ row.payload.briefingText }}</p>
<ul><li v-for="entity in row.payload.extraction?.entities" :key="entity.start">{{ entity.type }} · {{ entity.text }}</li></ul>
<small>{{ row.payload.participants.join(', ') }}</small>
<UiButton v-if="active!==row.id" variant="action" @click="join(row)">{{ t('Join room') }}</UiButton>
<UiButton v-else variant="action" @click="leave">{{ t('DISCONNECT') }} · {{ online }}</UiButton>
<div v-for="(entry,key) in row.payload.crdtState.activeAnnotations" :key="key">
{{ entry.value }}
<UiButton variant="action" v-if="write" :disabled="busy" @click="edit(row,key,null)">{{ t('Remove') }}</UiButton>
</div>
<div v-if="write"><label>{{ t('Notes') }} <input v-model.trim="notes[row.id]" maxlength="1000" /></label>
<UiButton variant="action" :disabled="busy||!notes[row.id]" @click="edit(row,noteId(),notes[row.id])">{{ t('ADD') }}</UiButton></div>
</section></fieldset></template>
<style scoped>
fieldset{min-width:0;border-radius:6px;border:1px solid #375169;padding:10px;margin:10px 0}
label{display:block;font-size:13px;margin:6px 0}
input,textarea{display:block;box-sizing:border-box;width:100%;background:#122333;color:inherit;border:1px solid #476078;border-radius:6px;padding:7px}
</style>
