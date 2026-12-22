import type { CutroomBridge } from '../../shared/api';

declare global {
  interface Window {
    cutroom: CutroomBridge;
  }
}

export {};
