import type { CSSProperties, ReactElement } from 'react';
import type { GlobeOptions } from './index.js';

export function Globe(props: {
  options: GlobeOptions;
  className?: string;
  style?: CSSProperties;
}): ReactElement;
