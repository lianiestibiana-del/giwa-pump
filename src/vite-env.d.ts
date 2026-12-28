/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_AMMORA_CONFIG_ID?: string;
  readonly VITE_AMMORA_DATA_API_URL?: string;
  readonly VITE_GIWA_RPC_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
