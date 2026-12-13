import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Observation } from "@coredrive/protocol";
import type { PushMessage } from "@coredrive/companion";
import { CompanionClient } from "./lib/companion.js";
import { createTransport } from "./lib/createTransport.js";
import { packetHash, parseFrame } from "./lib/frame.js";
import { isPhone, watchGps, type Fix } from "./lib/gps.js";
import { reconcile, type Drive, closeDrive, closing, closed, settle, count, enqueue, pending, retryLater } from "./lib/queue.js";
import type { Transport } from "./lib/transport.js";
import {
  accountState,
  clearSession,
  finalizeSession,
  getSession,
  getToken,
  getUsername,
  login,
  logout,
  postNoise,
  SESSION_STORAGE_KEY,
  setShareInfrastructure,
  syncContacts,
  upload,
  UploadError,
} from "./lib/api.js";

type Stage = "gate" | "login" | "radio" | "live" | "summary";

interface Counters {
  frames: number;
  queued: number;
  sent: number;
  duplicates: number;
  rejected: number;
  invalid: number;
  dropped: number;
  lastError: string | null;
}

const EMPTY: Counters = { frames: 0, queued: 0, sent: 0, duplicates: 0, rejected: 0, invalid: 0, dropped: 0, lastError: null };

/** Coordinates drift while the radio keeps moving, so a stale fix must not be stamped on new packets. */
const MAX_FIX_AGE_MS = 5_000;
const MAX_FIX_ACCURACY_M = 100;
const UPLOAD_INTERVAL_MS = 5_000;

export function App() {
  const [username, setUsername] = useState<string | null>(() => getUsername());
  const [stage, setStage] = useState<Stage>(() => {
    if (!isPhone()) return "gate";
    return getToken() && getUsername() ? "radio" : "login";
  });
  const [fix, setFix] = useState<Fix | null>(null);
  const [connected, setConnected] = useState(false);
  const [deviceName, setDeviceName] = useState("");
  const [counters, setCounters] = useState<Counters>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [zeroTx, setZeroTx] = useState<{ before: number; after: number; delta: number } | null>(null);
  const [shareRepeaters, setShareRepeaters] = useState(false);
  const [savingShare, setSavingShare] = useState(false);
  const shareRevision = useRef(0);

  const transport = useRef<Transport | null>(null);
  const client = useRef<CompanionClient | null>(null);
  const drive = useRef<Drive | null>(null);
  const polling = useRef<Promise<unknown> | null>(null);
  const fixRef = useRef<Fix | null>(null);
  const liveRef = useRef(false);
  const sessionRef = useRef<string | null>(null);
  const ownerRef = useRef<string | null>(null);
  const ready = useRef(false);
  const [recovering, setRecovering] = useState(false);
  const displayed = useRef<string | null>(null);
  const flushing = useRef(false);
  const noiseBusy = useRef(false);
  const shareRef = useRef(shareRepeaters);

  useEffect(() => {
    const watch = watchGps(
      (next) => {
        fixRef.current = next;
        setFix(next);
        setGpsError(null);
      },
      (message) => {
        // A failed fix invalidates the last one: never stamp new packets with it.
        fixRef.current = null;
        setFix(null);
        setGpsError(`GPS: ${message}`);
      },
    );
    return () => navigator.geolocation.clearWatch(watch);
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SESSION_STORAGE_KEY) return;
      const next = getUsername();
      setBusy(false);

      liveRef.current = false;
      sessionRef.current = null;
      ownerRef.current = null;
      ready.current = false;
      setRecovering(false);
      client.current?.disconnect();
      transport.current?.disconnect();
      client.current = null;
      transport.current = null;
      setConnected(false);
      setUsername(next);
      setStage(next ? "radio" : "login");
      setError(next ? "Session changed in another tab" : "Signed out in another tab");
    };

    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [username]);

  useEffect(() => {
    if (!username) return;
    const timer = window.setInterval(() => {
      void count(username).then((queued) => setCounters((current) => ({ ...current, queued })));
    }, 1500);
    return () => window.clearInterval(timer);
  }, [username]);

  const [profile, setProfile] = useState<{ token: string; generation: number } | null>(null);
  const [notice, setNotice] = useState("");
  const refresh = useCallback(async (remove = false) => {
    const snapshot = getSession();
    if (!snapshot) return;
    const { token, username: owner } = snapshot;
    try {
      const revision = shareRevision.current;
      const state = await accountState(token, remove);
      const discarded = await reconcile(owner, state.generation);
      if (getToken() !== token) return;
      setError(previous => previous === "Could not refresh account settings." ? null : previous);
      if (revision === shareRevision.current && revision % 2 === 0) {
        shareRef.current = state.sharing;
        setShareRepeaters(state.sharing);
      }
      if (remove || discarded) setNotice(`Account data deleted. Removed ${discarded} queued observations.`);
      if (drive.current && liveRef.current && drive.current.generation < state.generation) {
        liveRef.current = ready.current = false;
        sessionRef.current = ownerRef.current = null;
        client.current?.disconnect();
        transport.current?.disconnect();
        client.current = transport.current = null;
        setConnected(false);
        setRecovering(false);
        setStage("radio");
        setError("Account data deleted. Start a new drive.");
      }
      setProfile({ token, generation: state.generation });
    } catch (err) {
      if (getToken() !== token) return;
      if (err instanceof UploadError && err.status === 401) {
        clearSession();
        window.location.reload();
        return;
      }
      setError(remove ? "Could not confirm deletion. Check your connection and retry." : "Could not refresh account settings.");
    }
  }, []);
  const accountToken = getToken();
  useEffect(() => {
    shareRef.current = false;
    setShareRepeaters(false);
    displayed.current = null;
    setProfile(null);
    setNotice("");
    if (!accountToken) return;
    const sync = () => void refresh();
    sync();
    window.addEventListener("online", sync);
    const timer = window.setInterval(sync, 60000);
    return () => {
      window.removeEventListener("online", sync);
      window.clearInterval(timer);
    };
  }, [accountToken, refresh]);

  const flush = useCallback(async (keepalive = false) => {
    if (flushing.current) return;

    const snapshot = getSession();
    if (!snapshot || snapshot.token !== profile?.token) return;
    const account = snapshot.username;
    const token = snapshot.token;

    flushing.current = true;
    try {
      for (const job of await closing(account)) {
        if (getToken() !== token) return;
        try {
          await finalizeSession(job.session, token);
          await closed(job.session.id);
        } catch (err) {
          if (err instanceof UploadError && err.status === 409) return await refresh();
          setCounters(c => ({ ...c, lastError: err instanceof Error ? err.message : "Drive close pending" }));
          break;
        }
      }
      const items = await pending(account);
      if (items.length === 0) return;

      // The signed-in account can change while the queue is being read. Send only
      // when both the owner and the token are still the ones we selected for.
      if (getSession()?.token !== token || getSession()?.username !== account) return;

      const groups = new Map<string, typeof items>();
      for (const item of items) {
        const group = groups.get(item.sessionId) ?? [];
        group.push(item);
        groups.set(item.sessionId, group);
      }
      for (const [sessionId, rows] of groups) {
        const batches = [rows];
        while (batches.length) {
          if (getToken() !== token) return;
          const group = batches.shift()!;
          const ids = group.map(item => item.id);
          let result;
          try {
            result = await upload(
              { ...group[0]!.session, id: sessionId },
              group.map(item => ({ ...item.obs, receptionId: item.id })),
              token,
              keepalive,
            );
          } catch (error) {
            if (getToken() !== token) return;
            if (error instanceof UploadError && error.status === 409) return await refresh();
            if (error instanceof UploadError && error.status === 401) {
              // A later tab may have signed in while this request was pending.
              // Only clear the session that actually failed.
              if (getSession()?.token !== token) return;
              clearSession();
              setUsername(null);
              setStage("login");
              setError("Session expired");
              liveRef.current = false;
              sessionRef.current = null;
              ownerRef.current = null;
              ready.current = false;
              setRecovering(false);
              client.current?.disconnect();
              transport.current?.disconnect();
              client.current = null;
              transport.current = null;
              setConnected(false);
              return;
            }
            if (error instanceof UploadError && (error.status === 400 || error.status === 413)) {
              if (group.length > 1) {
                const mid = Math.floor(group.length / 2);
                batches.unshift(group.slice(0, mid), group.slice(mid));
                continue;
              }
              // An envelope error is not a receipt. Preserve the singleton for inspection.
              result = { accepted: 0, rejected: 1, duplicates: 0, errors: [{ index: 0, message: error.message }] };
            } else {
              await retryLater(ids, 15000);
              setCounters(c => ({ ...c, lastError: error instanceof Error ? error.message : "Upload failed" }));
              continue;
            }
          }
          await settle(ids, result.errors);
          if (getToken() !== token) return;
          setCounters(c => ({ ...c, queued: Math.max(0, c.queued - ids.length) }));
          if (displayed.current === sessionId) {
            const receipt = result;
            setCounters(c => ({ ...c, sent: c.sent + receipt.accepted,
              duplicates: c.duplicates + receipt.duplicates, rejected: c.rejected + receipt.rejected,
              lastError: receipt.errors[0]?.message ?? c.lastError }));
          }
        }
      }
    } catch (queueError) {
      setCounters((current) => ({
        ...current,
        lastError: queueError instanceof Error ? queueError.message : "Queue unavailable",
      }));
    } finally {
      flushing.current = false;
    }
  }, [profile, refresh]);

  // Uploading is owned by the queue, not by the radio: it keeps draining while a
  // session runs, after Stop, on the summary screen, and after a reload.
  useEffect(() => {
    if (!username || !getToken()) return;

    void flush();
    const timer = window.setInterval(() => void flush(), UPLOAD_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [username, flush]);

  // Best effort final upload when the phone navigates away or the tab is
  // backgrounded on iOS. The queue is durable, so a failed beacon loses nothing.
  useEffect(() => {
    const onPageHide = () => void flush(true);
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [flush]);
  // Noise is sampled every 30 s while listening. It is a receiver property, so
  // it needs a fresh fix and must not compete with the zero-TX stats read.
  useEffect(() => {
    if (stage !== "live") return;

    const tick = async () => {
      const active = client.current;
      const position = fixRef.current;
      const sessionId = sessionRef.current;
      const token = getToken();
      if (ownerRef.current !== getUsername() || !ready.current || !liveRef.current || !active || !position || !sessionId || !token || noiseBusy.current) return;
      if (position.accuracy > MAX_FIX_ACCURACY_M) return;
      if (Date.now() - position.time > MAX_FIX_AGE_MS) return;

      noiseBusy.current = true;
      try {
        const read = active.radioStats();
        polling.current = read;
        const stats = await read;
        if (client.current !== active || !ready.current || !liveRef.current || sessionRef.current !== sessionId || getToken() !== token) return;
        await postNoise(
          {
            sessionId,
            generation: drive.current!.generation,
            time: Math.floor(position.time / 1000),
            lat: position.lat,
            lon: position.lon,
            accuracyM: Math.round(position.accuracy),
            noiseFloorDbm: stats.noiseFloorDbm,
            lastRssi: stats.lastRssi,
            lastSnr: stats.lastSnr,
            txAirSecs: stats.txAirSecs,
            rxAirSecs: stats.rxAirSecs,
          },
          token,
        );
      } catch {
        // A missed sample is not worth interrupting the drive.
      } finally {
        noiseBusy.current = false;
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), 30_000);
    return () => window.clearInterval(timer);
  }, [stage]);

  const onPush = useCallback((push: PushMessage) => {
    if (!liveRef.current || push.kind !== "rx") return;

    const drop = () => setCounters((current) => ({ ...current, dropped: current.dropped + 1 }));
    const received = Date.now();
    const id = crypto.randomUUID();
    const raw = push.frame.slice();
    const parsed = parseFrame(raw);
    const position = fixRef.current;
    const sessionId = sessionRef.current;
    const account = ownerRef.current;
    const session = drive.current;
    if (!parsed) return setCounters(c => ({ ...c, invalid: c.invalid + 1 }));
    if (!position || !sessionId || !account || !session) return drop();
    if (getUsername() !== account) return drop();
    if (position.accuracy > MAX_FIX_ACCURACY_M) return drop();
    const age = received - position.time;
    if (age < 0 || age > MAX_FIX_AGE_MS) return drop();

    void packetHash(raw, parsed).then(async (hash) => {
      const obs: Observation = {
        type: "OBS",
        time: Math.floor(received / 1000),
        receptionId: id,
        fixAgeMs: Math.round(age),
        lat: position.lat,
        lon: position.lon,
        accuracyM: Math.round(position.accuracy),
        snr: push.snr,
        rssi: push.rssi,
        routeType: parsed.routeType,
        packetType: parsed.payloadType,
        hops: parsed.hops,
        hashSize: parsed.hashSize,
        path: parsed.path,
        heardId: parsed.heardId ?? undefined,
        packetHash: hash,
        payloadLen: parsed.payloadLen,
      };

      await enqueue({
        id,
        username: account,
        session,
        sessionId,
        obs,
        attempts: 0,
        nextAttemptAt: 0,
      });

      if (displayed.current !== sessionId) return;
      setCounters((current) => ({ ...current, frames: current.frames + 1 }));
    }).catch((error) => {
      if (displayed.current !== sessionId) return;
      setCounters((current) => ({
        ...current,
        lastError: error instanceof Error ? error.message : "Could not store observation",
      }));
    });
  }, []);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await login(String(form.get("username") ?? ""), String(form.get("password") ?? ""));
      setUsername(getUsername());
      setStage("radio");
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : "Login failed");
    } finally {
      setBusy(false);
    }
  }

  function syncRadioContacts(radio: CompanionClient): void {
    const token = getToken();
    // Absence of consent means the address book never leaves the phone.
    if (!token || !shareRef.current) return;
    void radio
      .contacts()
      .then((contacts) => {
        if (client.current === radio && getToken() === token && shareRef.current) {
          return syncContacts(contacts.filter((contact) => contact.nodeType === 2), token);
        }
      })
      .catch(() => {
        // Contacts are a bonus; the session still records raw frames.
      });
  }

  async function toggleShareRepeaters(next: boolean): Promise<void> {
    const token = getToken();
    if (!token || savingShare || profile?.token !== token) return;
    setSavingShare(true);
    setError(null);
    shareRevision.current++;
    shareRef.current = false;
    let confirmed = false;
    try {
      await setShareInfrastructure(next, token);
      if (token !== getToken()) return;
      confirmed = true;
      shareRef.current = next;
      setShareRepeaters(next);
      if (next && ready.current && client.current) syncRadioContacts(client.current);
    } catch {
      if (token === getToken()) setError("Sharing change not confirmed. Check the setting and retry.");
    } finally {
      shareRevision.current++;
      setSavingShare(false);
      if (!confirmed) void refresh();
    }
  }

  async function connectRadio(showAll = false) {
    setBusy(true);
    setError(null);
    const token = getToken();
    const link = createTransport();
    client.current?.disconnect();
    transport.current?.disconnect();
    transport.current = link;
    ready.current = false;
    const owns = () => transport.current === link && !!token && getToken() === token;
    // Each GATT generation gets a new request map, including the streamed contacts.
    const handshake = async () => {
      if (!owns()) throw new Error("Connection cancelled");
      const radio = new CompanionClient(link);
      client.current = radio;
      const info = await radio.start("coredrive");
      if (!owns() || client.current !== radio || !link.connected) throw new Error("Radio disconnected");
      radio.onPush(push => {
        if (owns() && client.current === radio && ready.current) onPush(push);
      });
      ready.current = true;
      setRecovering(false);
      setDeviceName(info.name ?? link.name);
      setConnected(true);
      setError(null);
      syncRadioContacts(radio);
    };
    link.onDisconnect(() => {
      if (!owns()) return;
      ready.current = false;
      client.current?.disconnect();
      client.current = null;
      setConnected(false);
      setRecovering(true);
      setError("Recording paused. Reconnecting to the radio…");
    });
    link.onReconnect(handshake);
    link.onReconnectFailed(() => {
      if (!owns()) return;
      setRecovering(false);
      setError("Radio did not reconnect. Choose the radio again.");
      link.disconnect();
      if (liveRef.current) void stop();
    });
    try {
      await link.connect({ allDevices: showAll });
      await handshake();
    } catch (failure) {
      link.disconnect();
      if (!owns()) return;
      client.current?.disconnect();
      client.current = null;
      setConnected(false);
      setRecovering(false);
      setError(failure instanceof Error ? failure.message : "Could not connect");
    } finally {
      if (owns()) setBusy(false);
    }
  }

  async function start() {
    const active = client.current;
    const token = getToken();
    if (!active || !token || !connected || !username || profile?.token !== token) return;
    setBusy(true);
    setError(null);
    drive.current = null;
    setZeroTx(null);
    const session: Drive = { generation: profile.generation, id: crypto.randomUUID(), client: "pwa", appVersion: "0.1.0",
      startedAt: new Date().toISOString(), device: transport.current!.name };
    try {
      session.txAirSecsBefore = (await active.radioStats()).txAirSecs;
    } catch {
      // An unavailable counter is not evidence of zero transmissions.
    } finally {
      setBusy(false);
    }
    if (client.current !== active || token !== getToken() || !transport.current?.connected) return;
    drive.current = session;
    displayed.current = sessionRef.current = session.id;
    ownerRef.current = username;
    liveRef.current = true;
    setCounters(EMPTY);
    setStage("live");
  }

  async function stop() {
    const active = client.current;
    const session = drive.current;
    const owner = ownerRef.current;
    if (!liveRef.current || !session || !owner) return;
    liveRef.current = false;
    setBusy(true);
    setRecovering(false);
    if (!ready.current) setError(message => message?.includes("Reconnecting") ? "Drive stopped while disconnected." : message);
    const endedAt = new Date().toISOString();
    let after: number | undefined;
    try {
      await polling.current?.catch(() => undefined);
      if (ready.current && active && client.current === active && transport.current?.connected) {
        after = (await active.radioStats()).txAirSecs;
      }
    } catch {
      // Close without a verdict if the radio went away.
    } finally {
      active?.disconnect();
      if (drive.current === session && sessionRef.current === session.id) {
        transport.current?.disconnect();
        ready.current = false;
        client.current?.disconnect();
        transport.current = client.current = null;
        setConnected(false);
        setRecovering(false);
      }
    }
    try {
      await closeDrive({ username: owner, session: { ...session, endedAt, txAirSecsAfter: after } });
    } catch {
      setCounters(c => ({ ...c, lastError: "Could not save the closing record" }));
    }
    setBusy(false);
    if (sessionRef.current !== session.id) return;
    const before = session.txAirSecsBefore;
    if (before !== undefined && after !== undefined) setZeroTx({ before, after, delta: after - before });
    sessionRef.current = ownerRef.current = null;
    setStage("summary");
    void flush();
  }

  async function signOut() {
    // Best effort revocation before the token is forgotten locally.
    ready.current = false;
    setRecovering(false);
    void logout();
    clearSession();
    setBusy(false);
    setUsername(null);
    liveRef.current = false;
    sessionRef.current = null;
    ownerRef.current = null;
    client.current?.disconnect();
    transport.current?.disconnect();
    client.current = null;
    transport.current = null;
    setConnected(false);
    setCounters(EMPTY);
    setStage("login");
  }

  return (
    <main className="shell">
      <header className="top">
        <div className="brand">
          <span className="dot" />
          <span className="wordmark">COREDRIVE</span>
        </div>
        <span className="pill">{stage === "live" ? (connected ? "listening" : "paused") : "passive only"}</span>
      </header>

      {notice && <p role="status">{notice}</p>}
      {stage === "gate" && (
        <section className="panel">
          <p className="eyebrow">phone tool</p>
          <h1>Open this on your phone.</h1>
          <p className="lede">
            CoreDrive connects to a MeshCore radio over Bluetooth. Desktop browsers cannot do that.
          </p>
          <p className="mono">
            <a href="https://wardrive.nemesh.uk">https://wardrive.nemesh.uk</a>
          </p>
          <p className="mono">
            <a href="/map">Open the audibility map</a>
          </p>
        </section>
      )}

      {stage === "login" && (
        <section className="panel">
          <p className="eyebrow">sign in</p>
          <h1>Use your UKMesh credentials.</h1>
          <p className="lede">The same MQTT username and password your radio uses. No new account.</p>
          <form className="form" onSubmit={handleLogin}>
            <label>
              Username
              <input name="username" autoComplete="username" required />
            </label>
            <label>
              Password
              <input name="password" type="password" autoComplete="current-password" required />
            </label>
            <button type="submit" disabled={busy}>
              {busy ? "Checking…" : "Sign in"}
            </button>
          </form>
          {error && <p className="error">{error}</p>}
        </section>
      )}

      {stage === "radio" && (
        <section className="panel">
          <p className="eyebrow">radio</p>
          <h1>{connected ? "Radio connected." : "Connect your radio."}</h1>
          <p className="lede">
            Turn on your MeshCore companion and bring it close. CoreDrive only listens; nothing is
            transmitted.
          </p>
          <label className="meta" style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
            <input
              type="checkbox"
              disabled={busy || savingShare || profile?.token !== accountToken}
              checked={shareRepeaters}
              onChange={(event) => void toggleShareRepeaters(event.target.checked)}
            />
            Share repeater locations on the public map
          </label>
          <p className="meta">
            Off by default. Only repeater contacts are sent; chat, room and sensor contacts never
            leave the phone.
          </p>
          {!connected ? (
            <>
              <button onClick={() => void connectRadio()} disabled={busy || recovering}>
                {busy ? "Connecting…" : "Choose radio"}
              </button>
              <button className="secondary" onClick={() => void connectRadio(true)} disabled={busy || recovering}>
                Show all Bluetooth devices
              </button>
              <p className="meta">
                Radio not listed? Turn on Bluetooth and Location, close the MeshCore app, then try
                again.
              </p>
            </>
          ) : (
            <>
              <p className="mono">{deviceName}</p>
              <button onClick={() => void start()} disabled={busy || profile?.token !== accountToken}>
                {busy ? "Checking radio…" : "Start listening"}
              </button>
            </>
          )}
          {fix ? (
            <p className="meta">
              GPS ±{Math.round(fix.accuracy)} m · {fix.lat.toFixed(4)}, {fix.lon.toFixed(4)}
            </p>
          ) : (
            <p className="meta">Waiting for a GPS fix.</p>
          )}
          {error && <p className="error">{error}</p>}
          {gpsError && <p className="error">{gpsError}</p>}
          {!connected && !recovering && <button className="link" disabled={busy || savingShare} onClick={() => {
            if (!window.confirm("Delete your drives, queued observations, noise samples and published repeaters? This cannot be undone.")) return;
            setBusy(true);
            setNotice("");
            void refresh(true).finally(() => setBusy(false));
          }}>Delete my drive data</button>}
          <button className="link" onClick={() => void signOut()}>
            Sign out
          </button>
        </section>
      )}

      {stage === "live" && (
        <section className="panel">
          <p className="eyebrow">{connected ? "listening" : "paused"}</p>
          {error && <p role="alert" className="error">{error}</p>}
          <h1>{counters.frames} packets</h1>
          <div className="stats">
            <div>
              <span className="stat-value">{counters.queued}</span>
              <span className="stat-label">account queue</span>
            </div>
            <div>
              <span className="stat-value">{counters.sent}</span>
              <span className="stat-label">sent</span>
            </div>
            <div>
              <span className="stat-value">{counters.dropped}</span>
              <span className="stat-label">dropped</span>
            </div>
            <div>
              <span className="stat-value">{fix ? `±${Math.round(fix.accuracy)}` : "—"}</span>
              <span className="stat-label">GPS m</span>
            </div>
          </div>
          <p className="meta">
            {fix ? `${fix.lat.toFixed(4)}, ${fix.lon.toFixed(4)}` : "No GPS fix yet"}
          </p>
          {counters.lastError && <p className="error">{counters.lastError}</p>}
          {gpsError && <p className="error">{gpsError}</p>}
          <button className="stop" disabled={busy} onClick={() => void stop()}>
            Stop
          </button>
        </section>
      )}

      {stage === "summary" && (
        <section className="panel">
          <p className="eyebrow">session</p>
          {error && <p role="alert" className="error">{error}</p>}
          <h1>{counters.frames} packets logged.</h1>
          <p className="lede">
            {counters.sent} uploaded, {counters.duplicates} duplicates, {counters.rejected} quarantined,
            {" "}{counters.invalid} unreadable. Account queue: {counters.queued}.
          </p>
          {counters.lastError && <p className="error">{counters.lastError}</p>}
          {counters.dropped > 0 && (
            <p className="meta">
              {counters.dropped} frames dropped because the GPS fix was missing, stale or too
              inaccurate. Bring the phone into the open and keep the screen awake.
            </p>
          )}
          {zeroTx ? (
            <p className={zeroTx.delta === 0 ? "meta" : "error"}>
              {zeroTx.delta === 0
                ? `Zero transmissions verified · tx_air_secs ${zeroTx.before} → ${zeroTx.after}`
                : `Zero-TX check FAILED · radio transmitted ${zeroTx.delta} s of airtime`}
            </p>
          ) : (
            <p className="error">Zero-TX not verified: this radio did not report tx_air_secs.</p>
          )}
          <button onClick={() => setStage("radio")}>Back to radio</button>
        </section>
      )}

      <footer className="foot">
        <span>passive only · zero transmissions</span>
        <span>
          <a href="/privacy">privacy</a> · audibility, not TX coverage
        </span>
      </footer>
    </main>
  );
}
