import { SchedulerPersistence } from "../../src/core/ports";
import { ScheduleDefinition, ScheduleHistoryRecord } from "../../src/core/scheduler-contracts";

export class MemorySchedulerStore implements SchedulerPersistence {
  definitions: ScheduleDefinition[] = [];
  history: ScheduleHistoryRecord[] = [];
  async loadSchedules(recentPerSchedule?: number) {
    const counts = new Map<string, number>();
    const rows = recentPerSchedule === undefined ? this.history : [...this.history].reverse().filter(row => {
      const count = counts.get(row.scheduleId) ?? 0;
      counts.set(row.scheduleId, count + 1);
      return count < recentPerSchedule;
    }).reverse();
    return {definitions: structuredClone(this.definitions), history: structuredClone(rows)};
  }
  async loadScheduleOccurrence(id: string) { return structuredClone(this.history.find(row => row.id === id)); }
  async commitScheduleChanges(changes: ScheduleDefinition[], records: ScheduleHistoryRecord[]) {
    const definitions = new Map(this.definitions.map(row => [row.id, row]));
    for (const row of changes) definitions.set(row.id, structuredClone(row));
    this.definitions = [...definitions.values()];
    const history = new Map(this.history.map(row => [row.id, row]));
    for (const record of records) history.set(record.id, structuredClone(record));
    this.history = [...history.values()];
  }
}
