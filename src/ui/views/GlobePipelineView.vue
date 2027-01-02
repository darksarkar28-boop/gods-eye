<script setup>
import {ref,onBeforeUnmount,watch} from 'vue';
import {t} from '../../i18n/index.js';
import {workspaceGlobe} from '../stores/globeWorkspace.js';
import {connectTrackPlan,drawTracks} from '../stores/trackPipeline.js';
import UiButton from '../kit/UiButton.vue';
const props=defineProps({items:Array,write:Boolean,busy:Boolean});
const capacity=ref(100000), state=ref(''), depth=ref(0), count=ref(0);
let generation=0,device,detach,surface;
function stop(){
 generation++;
 detach?.();detach=null;
 surface?.remove();surface=null;
 device?.destroy();device=null;
 depth.value=count.value=0;state.value='';
}
async function load(row,retry=true){
 stop();
 const token=generation;
 const app=workspaceGlobe();
 state.value=t('Loading');
 try{
  if(!app?.frame||!app.query||!app.canvas)throw Error();
  const adapter=await navigator.gpu?.requestAdapter();
  if(token!==generation)return;
  if(!adapter)throw Error();
  const next=await adapter.requestDevice();
  if(token!==generation){next.destroy();return}
  device=next;
  device.lost.then(()=>{
   if(token!==generation)return;
   if(retry)void load(row,false);
   else {stop();state.value=t('Unavailable')}
  });
  surface=document.createElement('canvas');
  Object.assign(surface.style,{position:'absolute',inset:'0',width:'100%',height:'100%',pointerEvents:'none'});
  surface.setAttribute('aria-hidden','true');
  app.canvas.after(surface);
  surface.width=app.canvas.width;surface.height=app.canvas.height;
  const target=drawTracks(device,surface,navigator.gpu.getPreferredCanvasFormat(),row.payload.trackCapacity);
  detach=connectTrackPlan(app,row.payload,target,(size,queued)=>{count.value=size;depth.value=queued});
  state.value=t('Ready');
 }catch{if(token===generation){stop();state.value=t('Unavailable')}}
}
watch(()=>props.items,stop);
onBeforeUnmount(stop);
defineExpose({createFields:()=>({trackCapacity:capacity.value})});
</script>
<template>
<fieldset><legend>{{ t('Globe') }} · {{ t('Overlay') }}</legend>
<label v-if="write">{{ t('Track') }} · {{ t('Capacity') }} <input type="number" v-model.number="capacity" min="1" max="250000" /></label>
<div v-for="row in items" :key="row.id">
<UiButton variant="action" :disabled="busy||row.status!=='active'" @click="load(row)">{{ t('Load') }} {{ row.title }}</UiButton>
</div>
<p v-if="state" role="status">{{ state }} · {{ t('Track') }} {{ count }} · {{ t('TILES') }} {{ depth }}
<UiButton variant="action" @click="stop">{{ t('DISCONNECT') }}</UiButton></p>
</fieldset>
</template>
<style scoped>
fieldset{min-width:0;border-radius:6px;border:1px solid #375169;padding:10px;margin:10px 0}
label{display:block;font-size:13px;margin:6px 0}
input,textarea{display:block;box-sizing:border-box;width:100%;background:#122333;color:inherit;border:1px solid #476078;border-radius:6px;padding:7px}
</style>
