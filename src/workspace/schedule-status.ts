import type { Locale } from "../i18n/locale.js";

export type ScheduleStatusSummary = {
  total: number; enabled: number; disabled: number; awaitingHandoff: number;
  completed: number; blocked: number; running: number; unknown: number; noRecord: number;
  schedulerEnabled: boolean; checkedAt: string;
};
/** Whole-message opt-in only. Do not interpret model text, quoted history or compound instructions. */
export function isScheduleStatusQuestion(message: string): boolean {
  const normalized = message.trim().replace(/[，,。？?！!、\s]/gu, "").toLowerCase().replace(/\.+$/u, "");
  return new Set([
    "/schedule-status", "检查一下hara的定时任务有没有正常的工作", "檢查一下hara的定時任務有沒有正常的工作",
    "检查hara的定时任务是否正常", "檢查hara的定時任務是否正常",
    "检查定时任务是否正常", "檢查定時任務是否正常", "定时任务是否正常", "定時任務是否正常",
    "查看定时任务状态", "查看定時任務狀態", "checkscheduledtaskstatus", "arescheduledtasksworking",
    "排程有沒有在跑", "排程有没有在跑", "cron正常嗎", "cron正常吗",
    "checkmyscheduledtasks", "請檢查定時任務是否正常", "请检查定时任务是否正常",
  ]).has(normalized);
}
export function renderScheduleStatus(status: ScheduleStatusSummary | null, locale: Locale): string {
  const en=locale==="en", hant=locale==="zh-Hant";
  if (!status) return en ? "Hara could not verify the saved schedule status. No tasks were run or changed." : hant ? "Hara 無法核實已保存的排程狀態，沒有執行或修改任務。" : "Hara 无法核实已保存的定时任务状态，没有执行或修改任务。";
  const s=status;
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(s.checkedAt));
  if(en) return `Hara · saved schedule status (checked ${time}): ${s.total} total, ${s.enabled} enabled, ${s.disabled} disabled, ${s.awaitingHandoff} awaiting handoff. Current-definition records: ${s.completed} completed, ${s.blocked} blocked, ${s.running} recorded running, ${s.unknown} unknown, ${s.noRecord} without a record. Workspace scheduler: ${s.schedulerEnabled ? "enabled in settings" : "disabled in settings"}. This only describes saved Workspace records, not live OS scheduler health or future runs. No task was run or changed.`;
  if(hant) return `Hara · 已保存排程狀態（${time}）：共 ${s.total} 項，啟用 ${s.enabled}、停用 ${s.disabled}、等待移交 ${s.awaitingHandoff}。目前定義的記錄：已完成 ${s.completed}、受阻 ${s.blocked}、記錄為執行中 ${s.running}、未知 ${s.unknown}、無記錄 ${s.noRecord}。工作空間排程設定：${s.schedulerEnabled ? "已啟用" : "已停用"}。這只反映保存的工作空間記錄，不能確認系統排程或未來執行正常；沒有執行或修改任務。`;
  return `Hara · 已保存定时任务状态（${time}）：共 ${s.total} 项，启用 ${s.enabled}、停用 ${s.disabled}、等待移交 ${s.awaitingHandoff}。当前定义的记录：已完成 ${s.completed}、受阻 ${s.blocked}、记录为执行中 ${s.running}、未知 ${s.unknown}、无记录 ${s.noRecord}。工作空间排程设置：${s.schedulerEnabled ? "已启用" : "已停用"}。这只反映保存的工作空间记录，不能确认系统排程或未来执行正常；没有执行或修改任务。`;
}
