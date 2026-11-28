/**
 * Every table that holds data belonging to one account. The delete-own-data
 * route walks this list in one transaction, so a new personal-data table that
 * is not added here is a bug the unit test will catch.
 */
export interface UserDataDeletion {
  /** Stable key used in the API response and the audit log. */
  key: string;
  table: string;
  column: "user_id" | "username" | "owner_id";
}

export const USER_DATA_DELETIONS: readonly UserDataDeletion[] = [
  { key: "observations", table: "observations", column: "user_id" },
  { key: "sessions", table: "sessions", column: "user_id" },
  { key: "queued", table: "ingest_outbox", column: "username" },
  { key: "noiseSamples", table: "noise_samples", column: "user_id" },
  { key: "repeaters", table: "repeaters", column: "owner_id" },
];
