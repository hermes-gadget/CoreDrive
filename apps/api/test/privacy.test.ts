import { describe, expect, it } from "vitest";
import { repeaterContacts, REPEATER_NODE_TYPE } from "../src/domain/privacy.js";

const contacts = [
  { pubkey: "a".repeat(64), nodeType: 1, name: "Alice" },
  { pubkey: "b".repeat(64), nodeType: 2, name: "Gateshead-RPT" },
  { pubkey: "c".repeat(64), nodeType: 3, name: "Room" },
  { pubkey: "d".repeat(64), nodeType: 4, name: "Sensor" },
];

describe("contact privacy", () => {
  it("treats repeater type 2 as the only infrastructure", () => {
    expect(REPEATER_NODE_TYPE).toBe(2);
  });

  it("drops chat, room and sensor contacts", () => {
    const result = repeaterContacts(contacts);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("Gateshead-RPT");
  });

  it("returns nothing when the address book has no repeaters", () => {
    expect(repeaterContacts(contacts.filter((contact) => contact.nodeType !== 2))).toEqual([]);
  });
});
