export function PrivacyPage() {
  return (
    <main className="shell">
      <header className="top">
        <div className="brand">
          <span className="dot" />
          <span className="wordmark">COREDRIVE</span>
        </div>
        <a className="pill" href="/">
          app
        </a>
      </header>

      <article className="legal">
        <p className="eyebrow">privacy</p>
        <h1>Location data, kept small.</h1>
        <p>
          CoreDrive logs what a MeshCore radio hears and where the phone was when it heard it.
          That is location data, so the defaults are conservative.
        </p>

        <h2>What is collected</h2>
        <ul>
          <li>UKMesh MQTT username, used as the account identity.</li>
          <li>Device model and radio configuration.</li>
          <li>GPS position, accuracy and timestamp when a packet is received.</li>
          <li>Radio metadata: SNR, RSSI, route type, packet type, hop count and path.</li>
        </ul>

        <h2>What is not collected</h2>
        <ul>
          <li>Message contents or contacts for people, rooms and sensors.</li>
          <li>Anything from the phone beyond location and the radio connection.</li>
          <li>Advertising or analytics identifiers.</li>
        </ul>

        <h2>What is public</h2>
        <p>
          If you turn on repeater sharing, we receive repeater names, keys, paths, coordinates and
          contact times. The public map may show exact repeater locations, names, keys and last-heard
          times. Turn sharing off to withdraw your contributions.
        </p>
        <p>
          The public map shows grid cells of roughly 250 metres, with timestamps bucketed to five
          minutes. It does not publish exact driver positions. Signed-in users can see
          their own exact observations.
        </p>

        <h2>Retention and deletion</h2>
        <p>
          Raw observations are kept for 180 days. Map cells are calculated from retained observations.
          During a drive, the app also sends a noise reading with your precise position every 30 seconds
          when available. Noise samples have no automatic expiry. On the disconnected radio screen,
          choose Delete my drive data to remove observations, noise samples, drives and shared repeaters.
          Other signed-in phones discard older queued positions when they reconnect. Deletion is logged.
        </p>

        <h2>Accounts</h2>
        <p>
          There is no signup. CoreDrive uses existing UKMesh MQTT credentials and stores no
          passwords.
        </p>

        <h2>Contact</h2>
        <p>
          Open an issue for privacy questions that do not involve a vulnerability. Security
          reports go through the private advisory flow in <code>SECURITY.md</code>.
        </p>

        <p className="legal-foot">
          <a href="/">Back to the app</a>
          <span>Last updated 27 October 2026</span>
        </p>
      </article>
    </main>
  );
}
