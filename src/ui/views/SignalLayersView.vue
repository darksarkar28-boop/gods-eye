<script setup>
import {ref,onBeforeUnmount} from 'vue';
import {t} from '../../i18n/index.js';
import UiButton from '../kit/UiButton.vue';
defineProps({items:Array,write:Boolean,busy:Boolean});
const emit=defineEmits(['change','ready']);
const data=ref(null),failed=ref(false);
let turn=0;
emit('ready',false);
async function read(event){
 const file=event.target.files[0],id=++turn;
 data.value=null;failed.value=false;emit('ready',false);
 if(!file)return;
 try{
  if(file.size>240000)throw Error();
  const doc=JSON.parse(await file.text());
  if(id!==turn)return;
  if(!Array.isArray(doc?.signals)||!doc.signals.length) throw Error();data.value={signals:doc.signals};
  emit('ready',true);
 }catch{if(id===turn)failed.value=true}
}
onBeforeUnmount(()=>{turn++;emit('ready',false)});
defineExpose({createFields:()=>data.value});
</script>
<template>
<fieldset><legend>{{ t('Source') }}</legend>
<label v-if="write">{{ t('Import') }} <input type="file" accept=".json" @change="read" /></label>
<p role="alert" v-if="failed">{{ t('Invalid JSON') + ' · 240 KB' }}</p>
<section v-for="row in items" :key="row.id">
<strong>{{ row.title }}</strong>
<UiButton variant="action" v-if="write" :disabled="busy||!data" @click="emit('change',row,data)">{{ t('Refresh') }}</UiButton>
<p>{{t('Status')}} · {{row.payload.queryResult.totalFused}}</p>
<ul><li v-for="signal in row.payload.signals" :key="signal.layer+signal.id">
{{signal.layer}} · {{signal.id}} · {{signal.severity}} · {{signal.source}} · {{new Date(signal.observedAt).toISOString()}} · {{Math.max(0,Math.floor((Date.now()-signal.observedAt)/1000)) + ' s' }}
</li></ul>
</section></fieldset></template>
<style scoped>
fieldset{min-width:0;border:1px solid #375169;border-radius:6px;padding:10px;overflow-wrap:anywhere}
section{margin-top:10px}input{max-width:100%}a{color:inherit;display:block}
</style>
