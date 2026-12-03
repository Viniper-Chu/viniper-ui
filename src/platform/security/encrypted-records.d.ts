export function readEncryptedRecords(file: string): Record<string, unknown>;
export function updateEncryptedRecords(file: string, edit: (records: Record<string, unknown>) => void | false): void;
export function clearEncryptedRecord(file: string, ref: string): void;
