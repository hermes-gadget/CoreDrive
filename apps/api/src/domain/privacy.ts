/** MeshCore advert node types. Only repeaters are public infrastructure. */
export const REPEATER_NODE_TYPE = 2;

export function repeaterContacts<T extends { nodeType: number }>(contacts: readonly T[]): T[] {
  return contacts.filter((contact) => contact.nodeType === REPEATER_NODE_TYPE);
}
