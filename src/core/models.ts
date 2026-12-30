export enum ProviderId {
  Claude = 'Claude',
  ChatGpt = 'ChatGpt',
  Cursor = 'Cursor',
  Google = 'Google',
}

export enum ConnectMode {
  WebLogin = 'WebLogin',
  ImportLocal = 'ImportLocal',
}

export enum ConnStatus {
  NotConnected = 'NotConnected',
  Active = 'Active',
  NeedsReconnect = 'NeedsReconnect',
  DataUnavailable = 'DataUnavailable',
}

export enum WindowKind {
  Other = 'Other',
  FiveHour = 'FiveHour',
  Weekly = 'Weekly',
  Monthly = 'Monthly',
}

export interface UsageWindow {
  label: string;
  usedPercent: number;
  /** ISO-8601 string or null. */
  resetsAt: string | null;
  spendUsd: number | null;
  kind: WindowKind;
}

export interface UsageSnapshot {
  id: ProviderId;
  account: string;
  plan: string;
  windows: UsageWindow[];
  status: ConnStatus;
  /** ISO-8601 string. */
  fetchedAt: string;
}
