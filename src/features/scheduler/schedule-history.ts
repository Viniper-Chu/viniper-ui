import type { ScheduleHistoryRecord } from "../../core/scheduler-contracts";

/** Resolve occurrence receipts by ID while keeping display windows in original insertion order. */
export class ScheduleHistory {
  static readonly limit = 50;
  private readonly records = new Map<string, ScheduleHistoryRecord>();
  private readonly recentIds: string[] = [];
  private readonly idsBySchedule = new Map<string, string[]>();

  constructor(rows: ScheduleHistoryRecord[] = []) {
    for (const row of rows) this.record(row);
  }

  record(row: ScheduleHistoryRecord, replacement = false): void {
    if (this.records.has(row.id)) {
      this.records.set(row.id, row);
      return;
    }
    // An archived receipt keeps its original sequence when its status is corrected.
    if (replacement) return;
    const scheduleIds = this.idsBySchedule.get(row.scheduleId) ?? [];
    scheduleIds.push(row.id);
    if (scheduleIds.length > ScheduleHistory.limit) this.records.delete(scheduleIds.shift()!);
    this.idsBySchedule.set(row.scheduleId, scheduleIds);
    this.recentIds.push(row.id);
    if (this.recentIds.length > ScheduleHistory.limit) this.recentIds.shift();
    this.records.set(row.id, row);
  }

  occurrence(id: string): ScheduleHistoryRecord | undefined {
    return this.records.get(id);
  }

  recent(scheduleId?: string): ScheduleHistoryRecord[] {
    const ids = scheduleId === undefined ? this.recentIds : this.idsBySchedule.get(scheduleId) ?? [];
    return ids.map(id => this.records.get(id)!).reverse();
  }
}
