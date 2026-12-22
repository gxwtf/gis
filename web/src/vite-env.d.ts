/// <reference types="vite/client" />

interface Window {
  CESIUM_BASE_URL?: string;
  __ION_TOKEN__?: string;
}

interface ImportMetaEnv {
  readonly BASE_URL: string;
  readonly VITE_MOCK?: string;
  readonly MODE: string;
}
