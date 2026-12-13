import { z } from "zod";

export const SERVICE_NAME = "coredrive";
export const SERVICE_VERSION = "0.1.0";

export const observationSchema = z.object({
  type: z.literal("OBS"),
  receptionId: z.string().uuid().optional(),
  fixAgeMs: z.number().int().min(0).max(5000).optional(),
  time: z.number().int().positive(),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(100000).optional(),
  snr: z.number().min(-40).max(40).optional(),
  rssi: z.number().int().min(-160).max(0).optional(),
  routeType: z.number().int().min(0).max(3),
  packetType: z.number().int().min(0).max(15),
  hops: z.number().int().min(0).max(63),
  hashSize: z.number().int().min(1).max(3),
  path: z.array(z.string().regex(/^[0-9a-f]{2,6}$/i)).max(64).default([]),
  heardId: z.string().regex(/^[0-9a-f]{2,6}$/i).optional(),
  senderKey: z.string().regex(/^[0-9a-f]{8,64}$/i).optional(),
  packetHash: z.string().regex(/^[0-9a-f]{2,64}$/i),
  payloadLen: z.number().int().min(0).max(255).optional(),
  channelHash: z.string().regex(/^[0-9a-f]{2,16}$/i).optional(),
  rawFrame: z.string().regex(/^[0-9a-f]+$/i).max(600).optional(),
});

export const sessionInfoSchema = z.object({
  generation: z.number().int().nonnegative().optional(),
  startedAt: z.string().datetime().optional(),
  id: z.string().uuid().optional(),
  client: z.string().max(64).optional(),
  appVersion: z.string().max(64).optional(),
  device: z.string().max(128).optional(),
  radioFreq: z.string().max(64).optional(),
  txAirSecsBefore: z.number().int().min(0).max(0xffffffff).optional(),
  txAirSecsAfter: z.number().int().min(0).max(0xffffffff).optional(),
});

export const ingestRequestSchema = z.object({
  session: sessionInfoSchema.optional(),
  data: z.array(observationSchema).min(1).max(200),
});

export const batchSchema = ingestRequestSchema.extend({ data: z.array(z.unknown()).min(1).max(200) });

export type Observation = z.infer<typeof observationSchema>;
export type SessionInfo = z.infer<typeof sessionInfoSchema>;
export type IngestRequest = z.infer<typeof ingestRequestSchema>;

const LAT_STEP = 0.00225;
const LON_STEP = 0.00384;

export function gridId(lat: number, lon: number): string {
  return `${Math.floor(lat / LAT_STEP)}:${Math.floor(lon / LON_STEP)}`;
}

export function gridCenter(grid: string): { lat: number; lon: number } {
  const [latIndex, lonIndex] = grid.split(":").map(Number);
  return {
    lat: (latIndex + 0.5) * LAT_STEP,
    lon: (lonIndex + 0.5) * LON_STEP,
  };
}

export const envelopeSchema = z.object({
  v: z.literal(1),
  kind: z.literal("observation"),
  id: z.string().uuid(),
  username: z.string().min(1).max(128),
  sessionId: z.string().uuid().nullable(),
  source: z.enum(["pwa", "api", "meshmapper-app"]),
  receivedAt: z.string().datetime(),
  generation: z.number().int().min(0).default(0),
  dedupeKey: z.string().length(64),
  obs: observationSchema,
});

export type Envelope = z.infer<typeof envelopeSchema>;
export interface NormalisedObservation {
  obs: Observation & { heardId?: string };
  heardId: string | null;
  lowResolution: boolean;
}

export type NormaliseResult =
  | { ok: true; value: NormalisedObservation }
  | { ok: false; error: string };

const ROUTE_TYPE_TRANSPORT_FLOOD = 0;
const ROUTE_TYPE_FLOOD = 1;
const PAYLOAD_TYPE_TRACE = 9;

/**
 * MeshCore only builds a repeater path on flood routes; direct routes carry the
 * remaining destinations and TRACE payloads carry per-hop SNR data, so neither
 * identifies a repeater that heard the packet.
 */
function derivesHeardId(routeType: number, packetType: number): boolean {
  const isFlood = routeType === ROUTE_TYPE_TRANSPORT_FLOOD || routeType === ROUTE_TYPE_FLOOD;
  return isFlood && packetType !== PAYLOAD_TYPE_TRACE;
}

export function normaliseObservation(obs: Observation, now = Math.floor(Date.now() / 1000)): NormaliseResult {
  if (!Number.isFinite(now)) return { ok: false, error: "invalid acceptance time" };
  if (obs.hops * obs.hashSize > 64) return { ok: false, error: "path exceeds 64 bytes" };
  if (obs.time > now + 600) return { ok: false, error: "timestamp is in the future" };
  if (obs.time < now - 60 * 60 * 24 * 30) return { ok: false, error: "timestamp older than 30 days" };
  if (obs.payloadLen === 0) return { ok: false, error: "missing payload" };

  if (obs.hops === 0) {
    if (obs.path.length !== 0) return { ok: false, error: "zero-hop observation has a path" };
    if (obs.heardId) return { ok: false, error: "zero-hop observation has a heard id" };
    return { ok: true, value: { obs, heardId: null, lowResolution: obs.hashSize < 2 } };
  }

  if (obs.path.length !== obs.hops) {
    return { ok: false, error: "path length does not match hop count" };
  }

  const expectedLength = obs.hashSize * 2;
  for (const hop of obs.path) {
    if (hop.length !== expectedLength) {
      return { ok: false, error: "path id does not match hash size" };
    }
  }

  const last = obs.path[obs.path.length - 1]!.toLowerCase();
  if (!derivesHeardId(obs.routeType, obs.packetType)) {
    if (obs.heardId) {
      return { ok: false, error: "heard id is only defined for flood, non-trace observations" };
    }
    return {
      ok: true,
      value: {
        obs: { ...obs, heardId: undefined },
        heardId: null,
        lowResolution: obs.hashSize < 2,
      },
    };
  }

  if (obs.heardId && obs.heardId.toLowerCase() !== last) {
    return { ok: false, error: "heard id does not match the last path hop" };
  }

  return {
    ok: true,
    value: {
      obs: { ...obs, heardId: last },
      heardId: last,
      lowResolution: obs.hashSize < 2,
    },
  };
}
