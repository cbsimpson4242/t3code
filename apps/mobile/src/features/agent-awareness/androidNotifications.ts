import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
  postLocalAlert?(scheme: string, data: Record<string, string>): boolean;
  setThreadWatchState?(wanted: boolean, running: number, connected: number): void;
  getThreadWatchStatus?(): {
    readonly serviceRunning: boolean;
    readonly wanted: boolean;
    readonly ignoringBatteryOptimizations: boolean;
  };
  requestBatteryExemptionOnce?(): boolean;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("T3AgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
}

export function configureAndroidAgentNotifications(
  deviceId: string,
  userId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure?.(deviceId, userId, appScheme(), ongoingEnabled);
}

export function showAndroidShowcaseAgentActivity(data: Record<string, string>): boolean {
  if (!native?.showShowcaseActivity) return false;
  native.showShowcaseActivity(appScheme(), data);
  return true;
}

export function clearAndroidAgentNotifications(): void {
  native?.clear?.();
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen?.(path);
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return Platform.OS === "android" && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings?.()) {
    await Linking.openSettings();
  }
}

/** Native key of the headless JS task that keeps timers running beside the background service. */
export const ANDROID_THREAD_WATCH_TASK_KEY = "T3ThreadWatchKeepAlive";

export function supportsAndroidThreadWatch(): boolean {
  return (
    typeof native?.postLocalAlert === "function" &&
    typeof native?.setThreadWatchState === "function"
  );
}

/** Posts a thread alert on the relay alerts' channel; it opens `alert_path` when tapped. */
export function postAndroidLocalThreadAlert(data: {
  readonly alert_id: string;
  readonly alert_title: string;
  readonly alert_body: string;
  readonly alert_path: string;
  readonly alert_group: string;
}): boolean {
  return native?.postLocalAlert?.(appScheme(), data) ?? false;
}

export function setAndroidThreadWatchState(wanted: boolean, running: number, connected: number) {
  native?.setThreadWatchState?.(wanted, running, connected);
}

export function requestAndroidBatteryExemptionOnce(): boolean {
  return native?.requestBatteryExemptionOnce?.() ?? false;
}

export function getAndroidThreadWatchStatus() {
  return native?.getThreadWatchStatus?.() ?? null;
}
