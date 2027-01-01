<script setup>
import {computed,ref} from 'vue';
import {t} from '../../i18n/index.js';
import UiSelect from '../kit/UiSelect.js';
import UiButton from '../kit/UiButton.vue';

const props=defineProps({features:Array,items:Array,busy:Boolean,write:Boolean});
const emit=defineEmits(['report','refresh']);
const cellId=ref(''),h3=ref(''),nic=ref(8),nac=ref(9),jump=ref(0);
const available=computed(()=>props.items.filter(row=>row.status==='active'));
const polygons=computed(()=>{
 const centre=props.features[0]?.properties.lon??0;
 return props.features.map(feature=>{
  const target=feature.properties.lon;
  const x=centre+((target-centre+540)%360)-180;
  const points=feature.geometry.coordinates[0].map(([lon,lat])=>[x+((lon-target+540)%360)-180,-lat]);
  return {id:feature.id,points,info:feature.properties};
 });
});
const bounds=computed(()=>{
 const points=polygons.value.flatMap(p=>p.points);
 const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);
 const left=Math.min(...xs),top=Math.min(...ys);
 const w=Math.max(...xs)-left,h=Math.max(...ys)-top;
 const pad=Math.max(w,h)*0.1;
 return [left-pad,top-pad,w+2*pad,h+2*pad].join(' ');
});
function submit(){
 if(!available.value.some(row=>row.id===cellId.value))return;
 emit('report',{cellId:cellId.value,h3Index:h3.value,nicScore:nic.value,nacpScore:nac.value,aisJumpKm:jump.value});
}
</script>

<template>
 <section id="gnss-map">
  <header><strong>{{ t('GNSS Integrity') }} · {{ t('Map') }}</strong>
   <UiButton variant="action" :disabled="busy" @click="emit('refresh')">{{ t('Refresh') }}</UiButton>
  </header>
  <p v-if="!polygons.length" role="status">{{ t('none yet') }} · ≥ 2 {{ t('Sources') }} / 30 s</p>
  <svg v-else :viewBox="bounds" role="img" :aria-label="t('Map')">
   <polygon v-for="polygon of polygons" :key="polygon.id" :points="polygon.points.map(p=>p.join(',')).join(' ')" :fill="polygon.info.severity==='critical'?'#fa5948':'#f8b33e'" stroke="#162932" vector-effect="non-scaling-stroke">
    <title>{{ polygon.id }} · {{ polygon.info.severity }}</title>
   </polygon>
  </svg>
  <p v-for="{id,info} of polygons" :key="id">{{ info.lat.toFixed(4) }}, {{ info.lon.toFixed(4) }} · {{ info.severity }} · {{ info.agreeing }}/{{ info.feeders }} {{ t('Sources') }} · {{ new Date(info.expiresAt).toISOString().slice(11,19) }} <span translate="no">UTC</span></p>
  <form v-if="write && available.length" @submit.prevent="submit">
   <UiSelect id="gnss-area" v-model="cellId" required :aria-label="t('Area')">
    <option value="" disabled>{{ t('Area') }}</option>
    <option v-for="row of available" :key="row.id" :value="row.id">{{ row.title }}</option>
   </UiSelect>
   <label>H3<input id="gnss-index" v-model.trim="h3" pattern="[0-9a-f]{15}" required maxlength="15"/></label>
   <label><span translate="no">NIC</span><input type="number" min="0" max="11" v-model.number="nic" required /></label>
   <label><span translate="no">NACp</span><input type="number" min="0" max="11" v-model.number="nac" required /></label>
   <label><span translate="no">AIS Δ</span> {{ t('km') }}<input type="number" min="0" step="any" v-model.number="jump" required /></label>
   <UiButton id="gnss-submit" type="submit" variant="primary" :disabled="busy">{{ t('Report') }}</UiButton>
  </form>
 </section>
</template>

<style scoped>
section{padding:12px;border:1px solid #375169;border-radius:9px;background:#102230}
svg{width:100%;height:160px;background:#071822}
header,form{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
label{display:grid;flex:1;min-width:68px}
label:first-of-type,select{width:100%;flex-basis:100%}
input,select{min-width:0;padding:7px;border-radius:5px;border:1px solid #506478;background:#0c1722;color:inherit}
</style>
