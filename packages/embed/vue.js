import { defineComponent, h, ref, watch } from 'vue';
import { mountGlobe } from './index.js';

export const Globe = defineComponent({
  name: 'GodsEyeGlobe',
  props: { options: { type: Object, required: true } },
  setup(props) {
    const target = ref(null);
    watch(
      [target, () => props.options],
      ([element, options], _previous, onCleanup) => {
        if (element) onCleanup(mountGlobe(element, options).destroy);
      },
      { flush: 'post' },
    );
    return () => h('div', { ref: target });
  },
});
