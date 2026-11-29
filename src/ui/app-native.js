/**
 * app-native.js — Android shell bridge connection.
 *
 * Re-arms the daily reminder on every open and wires the permission-change
 * callback for native WebView hosts. Uses shared state from app-state.js
 * (store) and functions from core/reminders.js and core/native.js.
 */
import { store } from "../core/store.js?v=mx2565kz";
import { isNative } from "../core/native.js?v=mx2565kz";
import { syncDailyReminder } from "../core/reminders.js?v=mx2565kz";
import { renderRoute } from "../app.js?v=mx2565kz";

export function connectNativeShell() {
  // Re-arm the reminder on every open. In a browser this schedules the in-page
  // Notification while the tab is open; in the Android shell it arms an alarm.
  syncDailyReminder(store);
  if (!isNative()) return;
  window.__padhlePermissionChanged = () => renderRoute("permission");
}
