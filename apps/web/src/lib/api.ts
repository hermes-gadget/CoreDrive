import type { ContactPush } from "@coredrive/companion";
import type { Observation } from "@coredrive/protocol";

export const SESSION_STORAGE_KEY = "coredrive.session";
const SESSION_KEY = SESSION_STORAGE_KEY;
const TOKEN_KEY = "coredrive.token";
const USERNAME_KEY = "coredrive.username";

interface StoredSession {
  token: string;
  username: string;
}

import type { SessionInfo } from "@coredrive/protocol";

export interface UploadResult {
  statuses: ("accepted" | "duplicate" | "rejected")[];
  sessionId: string;
  accepted: number;
  rejected: number;
  duplicates: number;
  errors: Array<{ index: number; message: string }>;
}

export async function finalizeSession(
  session: SessionInfo & { id: string; endedAt: string }, token: string,
): Promise<void> {
  const response = await fetch(`/api/v1/sessions/${session.id}/finalize`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(session),
    signal: AbortSignal.timeout(10000),
    keepalive: true,
  });
  if (!response.ok) throw new UploadError(`Drive close failed (${response.status})`, response.status);
}

export async function syncContacts(contacts: ContactPush[], token = getToken()): Promise<void> {
  if (!token || contacts.length === 0) return;

  const response = await fetch("/api/v1/registry/contacts", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      contacts: contacts.map((contact) => ({
        pubkey: contact.pubkey,
        nodeType: contact.nodeType,
        flags: contact.flags,
        outPath: contact.outPath,
        outPathLen: contact.outPathLen,
        name: contact.name,
        lastAdvert: contact.lastAdvert,
        lat: contact.lat,
        lon: contact.lon,
        lastMod: contact.lastMod,
      })),
    }),
    signal: AbortSignal.timeout(20000),
  });

  if (!response.ok) {
    throw new UploadError(`Contact sync failed (${response.status})`, response.status);
  }
}

export interface NoiseSample {
  generation: number;
  sessionId?: string;
  time: number;
  lat: number;
  lon: number;
  accuracyM?: number;
  noiseFloorDbm?: number;
  lastRssi?: number;
  lastSnr?: number;
  txAirSecs?: number;
  rxAirSecs?: number;
}

export async function postNoise(sample: NoiseSample, token: string): Promise<void> {
  const response = await fetch("/api/v1/noise", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(sample),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new UploadError(`Noise sample failed (${response.status})`, response.status);
}

export async function setShareInfrastructure(share: boolean, token: string): Promise<void> {
  const response = await fetch("/api/v1/me/settings", {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ shareInfrastructure: share }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new UploadError(`Settings failed (${response.status})`, response.status);
}

export async function clearContacts(token: string): Promise<void> {
  const response = await fetch("/api/v1/registry/contacts", {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new UploadError(`Contact removal failed (${response.status})`, response.status);
}

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

function readStoredSession(): StoredSession | null {
  const raw = localStorage.getItem(SESSION_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<StoredSession>;
      if (typeof parsed.token === "string" && typeof parsed.username === "string") {
        return { token: parsed.token, username: parsed.username };
      }
    } catch {
      // Fall through to the legacy pair.
    }
  }

  // Migrate the old split keys in one write, so a concurrent tab cannot pair a
  // token from one account with the username from another.
  const token = localStorage.getItem(TOKEN_KEY);
  const username = localStorage.getItem(USERNAME_KEY);
  if (!token || !username) return null;

  const session = { token, username };
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USERNAME_KEY);
  return session;
}

export function getSession(): StoredSession | null {
  return readStoredSession();
}

export function getToken(): string | null {
  return readStoredSession()?.token ?? null;
}

export function getUsername(): string | null {
  return readStoredSession()?.username ?? null;
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(SESSION_KEY);
}

/** Forget both halves of the session so a stale name can never outlive its token. */
export function clearSession(): void {
  localStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USERNAME_KEY);
}

export async function login(username: string, password: string): Promise<void> {
  const response = await fetch("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? "Login failed");
  }

  const body = (await response.json()) as { token: string; user?: { username?: string } };
  const session = {
    token: body.token,
    username: body.user?.username ?? username,
  };
  // One atomic record: token and username can never be read as a mixed pair.
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USERNAME_KEY);
}

/**
 * Best effort revocation. The endpoint may not be deployed yet and a network
 * failure must never trap the user in a signed-in session.
 */
export async function logout(): Promise<void> {
  const token = getToken();
  if (!token) return;

  try {
    await fetch("/api/v1/auth/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Ignored on purpose: local sign-out is authoritative.
  }
}

export async function upload(
  session: SessionInfo,
  observations: Observation[],
  token = getToken(),
  keepalive = false,
): Promise<UploadResult> {
  if (!token) throw new Error("Not signed in");

  const response = await fetch("/api/v1/ingest", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ session, data: observations }),
    keepalive,
    signal: AbortSignal.timeout(20000),
  });

  if (!response.ok) {
    throw new UploadError(`Upload failed (${response.status})`, response.status);
  }

  const result = (await response.json()) as UploadResult;
  const { statuses, errors, accepted, duplicates, rejected } = result;
  if (response.status !== 202 || result.sessionId !== session.id ||
      !Array.isArray(statuses) || statuses.length !== observations.length ||
      statuses.filter(s => s === "accepted").length !== accepted ||
      statuses.filter(s => s === "duplicate").length !== duplicates ||
      statuses.filter(s => s === "rejected").length !== rejected ||
      accepted + duplicates + rejected !== observations.length ||
      !Array.isArray(errors) || errors.length !== rejected ||
      new Set(errors.map(e => e.index)).size !== rejected ||
      errors.some(e => !Number.isInteger(e.index) || statuses[e.index] !== "rejected" || !e.message)) {
    throw new Error("Incomplete upload receipt; kept the observations");
  }
  return result;
}
export async function accountState(token: string, remove = false) {
  const response = await fetch(remove ? "/api/v1/me/data" : "/api/v1/me", {
    method: remove ? "DELETE" : "GET", cache: "no-store",
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new UploadError(`Account request failed (${response.status})`, response.status);
  const body = await response.json();
  if (!Number.isSafeInteger(body.generation) || body.generation < 0) throw new Error("Missing account generation");
  return { generation: body.generation as number, sharing: body.settings?.shareInfrastructure === true };
}
