export type CodexSpeed = 'Standard' | 'Fast' | 'Ultrafast';

export interface CycleModel {
  speed?: CodexSpeed;
  business?: boolean;
  model: string;
  input?: number;
  cached?: number;
  output?: number;
  tokens: number;
  cost: number;
}
export interface CycleReport {
  key: string;
  label: string;
  start: number;
  reset: number;
  end: number;
  pct: number;
  plan?: string;
  originalFull?: number|null;
  sky?: import('./skydive').SkyUsage;
  asOf: number;
  models: CycleModel[];
  source: 'replay' | 'live';
  full: number | null;
  partial?: boolean;
}
