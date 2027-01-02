import { createElement, useEffect, useRef } from 'react';
import { mountGlobe } from './index.js';

export function Globe({ options, className, style }) {
  const target = useRef(null);
  useEffect(() => {
    const globe = mountGlobe(target.current, options);
    return globe.destroy;
  }, [options]);
  return createElement('div', { ref: target, className, style });
}
