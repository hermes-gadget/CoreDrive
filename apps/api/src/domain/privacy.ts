/** MeshCore advert node types. Only repeaters are public infrastructure. */
export const REPEATER_NODE_TYPE = 2;

export function repeaterContacts<T extends { nodeType: number }>(contacts: readonly T[]): T[] {
  return contacts.filter((contact) => contact.nodeType === REPEATER_NODE_TYPE);
}
export async function changeSharing(pool: import("pg").Pool, user: string, enabled: boolean) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const updated = await db.query("UPDATE users SET share_infrastructure = $2 WHERE id = $1", [user, enabled]);
    if (updated.rowCount !== 1) throw new Error("Missing account");
    const deleted = enabled ? 0 : (await db.query("DELETE FROM repeaters WHERE owner_id = $1", [user])).rowCount;
    await db.query("COMMIT");
    return deleted ?? 0;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
