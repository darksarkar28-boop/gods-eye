export interface Camera {
  lat: number;
  lon: number;
  altitude_m?: number;
  heading_deg?: number;
  pitch_deg?: number;
}

export interface GlobeOptions {
  /** Homepage URL of the Gods Eye host. */
  url: string;
  /** Public embed key registered on the globe host. */
  apiKey: string;
  title?: string;
  theme?: {
    background?: string;
    foreground?: string;
    accent?: string;
  };
  camera?: Camera;
  /** CSS height, including its units. */
  height?: string;
  timeoutMs?: number;
  loadingText?: string;
  errorText?: string;
}

export interface MountedGlobe {
  element: HTMLDivElement;
  iframe: HTMLIFrameElement;
  /** Resolves when the app and any initial camera request have finished. */
  ready: Promise<void>;
  setCamera(camera: Camera): Promise<void>;
  destroy(): void;
}

export function mountGlobe(
  target: Element | string,
  options: GlobeOptions,
): MountedGlobe;
