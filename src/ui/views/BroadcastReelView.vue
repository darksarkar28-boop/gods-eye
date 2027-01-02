<script setup>
import {ref,onBeforeUnmount} from 'vue';
import {t} from '../../i18n/index.js';
import UiButton from '../kit/UiButton.vue';
import UiSelect from '../kit/UiSelect.js';
const props=defineProps({items:Array,write:Boolean,busy:Boolean,request:Function});
const emit=defineEmits(['change','refresh','ready']);
const resolution=ref('3840x2160'),codec=ref('prores_422_hq'),fps=ref(24);
const options=values=>values.map(value=>({label:String(value),value:String(value)}));
const frames=ref(null),failure=ref(false),progress=ref(''),watching=ref('');
emit('ready',true);
let version=0,stream,download;
onBeforeUnmount(()=>{version++;stream?.abort();download?.abort()});
async function read(event){
 const file=event.target.files[0],id=++version;
 frames.value=null;failure.value=false;emit('ready',!file);
 if(!file)return;
 try{
  if(file.size>200000)throw Error();
  const doc=JSON.parse(await file.text());
  if(id!==version)return;
  const rows=doc?.keyframes??doc;
  if(!Array.isArray(rows)||!rows.length||rows.length>500)throw Error();
  frames.value=rows;emit('ready',true);
 }catch{if(id===version)failure.value=true}
}
function createFields(){
 return {resolution:resolution.value,codec:codec.value,fps:Number(fps.value),...(frames.value?{keyframes:frames.value,durationSec:Math.max(1/Number(fps.value),frames.value.at(-1).timeSec)}:{})};
}
async function save(row,type){
 download?.abort();
 const controller=download=new AbortController();failure.value=false;
 try{
  const res=await props.request(row,type,controller.signal);
  const file=URL.createObjectURL(await res.blob());
  const link=document.createElement('a');
  link.href=file;link.download=row.id+(type==='script.py'?'.py':'.mov');link.click();
  setTimeout(()=>URL.revokeObjectURL(file),1000);
 }catch{if(!controller.signal.aborted)failure.value=true}
}
async function observe(row){
 stream?.abort();
 const controller=stream=new AbortController();watching.value=row.id;progress.value='';failure.value=false;
 try{
  const response=await props.request(row,'stream',controller.signal);
  let pending='';
  for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
   const blocks=(pending+chunk).split('\n\n');pending=blocks.pop();
   for(const block of blocks){
    if(!block.startsWith('data: '))continue;
    const state=JSON.parse(block.slice(6));
    progress.value=state.status+' · '+state.frames+' / '+state.total;
    if(!['rendering','queued'].includes(state.status))emit('refresh');
   }
  }
 }catch{if(!controller.signal.aborted)failure.value=true}
 finally{if(stream===controller)watching.value=''}
}
defineExpose({createFields});
</script>
<template>
<fieldset>
<legend>{{t('Video')}}</legend>
<div v-if="write">
<label>{{t('Resolution')}}<UiSelect v-model="resolution" :options="options(['1920x1080','3840x2160','7680x4320'])"/></label>
<label>{{t('Video')}}<UiSelect v-model="codec" :options="options(['h264_broadcast','h265_10bit','prores_422_hq','dnxhd_hqx'])"/></label>
<label>{{t('Time')}}<UiSelect v-model="fps" :options="options([24,30,60])"/></label>
<label>{{t('Import')}} <input type="file" accept=".json" @change="read"/></label>
</div>
<p v-if="failure" role="alert">{{t('LOAD FAILED')}}</p>
<section v-for="row in items" :key="row.id">
<strong>{{row.title}}</strong>
<p>{{row.payload.resolution}} · {{row.payload.codec}} · {{row.status}}</p>
<UiButton variant="action" @click="save(row,'script.py')">{{t('Save')+' · .py'}}</UiButton>
<UiButton variant="action" v-if="row.status==='completed'" @click="save(row,'artifact')">{{t('Save')+' · .mov'}}</UiButton>
<template v-else-if="['rendering','queued'].includes(row.status)">
<UiButton variant="action" :disabled="watching===row.id" @click="observe(row)">{{t('Status')}}</UiButton>
<output v-if="watching===row.id">{{progress}}</output>
<UiButton variant="action" v-if="write" :disabled="busy" @click="emit('change',row,{status:'cancelled'})">{{t('Cancel')}}</UiButton>
</template>
<UiButton v-else-if="write" variant="action" :disabled="busy" @click="emit('change',row,{status:'queued'})">{{t('Video')}} · {{t('Play')}}</UiButton>
</section>
</fieldset>
</template>
<style scoped>
fieldset{min-width:0;border:1px solid #375169;border-radius:6px;padding:10px}
label{display:block;margin:6px 0}input,select{max-width:100%}section{margin-block:10px}
</style>
