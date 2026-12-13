import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { ingestRoutes } from "../src/routes/ingest.js";
import { noiseRoutes } from "../src/routes/noise.js";
import { meRoutes } from "../src/routes/me.js";
import { registryRoutes } from "../src/routes/registry.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../src/db/pool.js", () => ({ pool: { query, connect: async () => ({ query, release() {} }) } }));
vi.mock("../src/auth/authenticate.js", () => ({ authenticate: async (req: any) => {
  req.auth = { username: "driver", userId: "driver" };
} }));

const app = Fastify();
app.register(noiseRoutes).register(ingestRoutes).register(meRoutes).register(registryRoutes);
const obs = { type: "OBS", time: Math.floor(Date.now()/1000), lat: 1, lon: 1,
  routeType: 1, packetType: 5, hops: 0, hashSize: 1, path: [], packetHash: "abcd" };
const id = "37d471bb-3df5-4f21-a036-d23db7db12ec";
function setup(generation = 0) {
  query.mockReset().mockImplementation(async (sql: string) => ({
    rows: sql.includes("users") ? [{ data_generation: generation }] : [{ user_id: "driver", id }],
    rowCount: 1,
  }));
}
const statements = () => query.mock.calls.map(([sql]) => sql).join("\n");
it("isolates schema and semantic failures without truncating results", async () => {
  setup();
  const data = [obs, ...Array(11).fill({ ...obs, rssi: -170 }), { ...obs, hops: 3 }, obs];
  const res = await app.inject({ method: "POST", url: "/api/v1/ingest", payload: { data } });
  expect(res.statusCode).toBe(202);
  expect(res.json().errors.map((e: any) => e.index)).toEqual(Array.from({length:12}, (_, i) => i+1));
  expect(res.json().statuses).toEqual(["accepted", ...Array(12).fill("rejected"), "accepted"]);
  expect(statements().match(/INSERT INTO ingest_outbox/g)).toHaveLength(2);
});
it("closes an offline drive before its first upload and protects finalized evidence", async () => {
  setup();
  const res = await app.inject({ method: "POST", url: `/api/v1/sessions/${id}/finalize`,
    payload: { device: "radio A", txAirSecsBefore: 5, txAirSecsAfter: 5 } });
  expect(res.statusCode).toBe(200);
  expect(statements()).toMatch(/INSERT INTO sessions/);
  expect(statements()).toContain("sessions.ended_at IS NOT NULL");
  setup();
  await app.inject({ method: "POST", url: "/api/v1/ingest", payload: { session: { id }, data: [obs] } });
  expect(statements()).toContain("sessions.ended_at IS NOT NULL");
});
it.each([undefined, 0, 1])("refuses legacy or stale capture generation %s after deletion", async generation => {
  setup(2);
  for (const [url, payload] of [
    ["/api/v1/ingest", { data: [obs], session: { id, generation } }],
    [`/api/v1/sessions/${id}/finalize`, { generation }],
    ["/api/v1/noise", { generation, time: obs.time, lat: 1, lon: 1 }],
  ] as const) {
    const response = await app.inject({ method: "POST", url, payload });
    expect(response.statusCode).toBe(409);
    expect(statements()).not.toMatch(/INSERT INTO (sessions|noise_samples|ingest_outbox)/);
  }
});
it("locks consent before sync and rolls back withdrawal if removal fails", async () => {
  setup();
  const denied = await app.inject({ method: "POST", url: "/api/v1/registry/contacts",
    payload: { contacts: [{ pubkey: "ab".repeat(32), nodeType: 2 }] } });
  expect(denied.statusCode).toBe(403);
  expect(statements()).toMatch(/BEGIN[\s\S]*SELECT share_infrastructure.*FOR UPDATE[\s\S]*ROLLBACK/);
  setup();
  query.mockImplementation(async sql => {
    if (sql.includes("DELETE FROM repeaters")) throw new Error("failed withdrawal");
    return { rows: [{}], rowCount: 1 };
  });
  const failed = await app.inject({ method: "PATCH", url: "/api/v1/me/settings",
    payload: { shareInfrastructure: false } });
  expect(failed.statusCode).toBe(500);
  expect(statements()).toMatch(/BEGIN[\s\S]*UPDATE users[\s\S]*DELETE FROM repeaters[\s\S]*ROLLBACK/);
});
