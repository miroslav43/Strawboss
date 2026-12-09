// Reads `tailscale status --json` on stdin and emits SQL that syncs each fleet phone's
// tailscale_online / tailscale_ip / tailscale_last_seen by matching the Tailscale peer
// HostName to devices.tailscale_hostname. Piped to psql by `strawboss.sh fleet:tailscale-sync`.
// (The backend container can't reach the tailnet, so this runs on the host.)
//
// ONE atomic UPDATE (N03). It used to emit "reset every device to false" and then one
// UPDATE per online peer, as separate statements = separate commits, every 60 s:
//   - ~18 rows rewritten per run just for the reset (4.16 M row writes over the window
//     the status check measured), most of them false -> false;
//   - for a few ms after the reset commit, every phone read as offline (the red dot).
// Now a single statement computes the final state per device and only writes rows that
// actually change (plus the online peers, whose last_seen advances each run).
//
// Semantics are unchanged:
//   online peer      -> tailscale_online = true, updated_at = now(), tailscale_ip = peer IP
//                       (if it has one), tailscale_last_seen = real LastSeen, else now()
//   everything else  -> tailscale_online = false (ip / last_seen left as they were)

let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let s;
  try {
    s = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const peers = Object.values(s.Peer ?? s.Peers ?? {});
  // Single-quoted SQL literal. Also drops NUL, which Postgres text cannot hold.
  const q = (v) => `'${String(v).replace(/\0/g, '').replace(/'/g, "''")}'`;
  // A peer counts as online if Tailscale reports it Online, OR it was seen within a grace
  // window — so a brief Doze/network blip doesn't flip the dot to red on a phone that's
  // really fine. Only a genuine outage (no battery/internet for > GRACE) shows offline.
  const GRACE_MS = 5 * 60 * 1000;
  const now = Date.now();

  /** host -> { ip, lastSeen } for peers that are online; a later duplicate HostName wins. */
  const online = new Map();
  for (const p of peers) {
    const host = (p.HostName ?? '').toLowerCase();
    if (!host) continue;
    // A currently-connected peer reports LastSeen as the zero value (year 0001) — treat that
    // (and anything pre-2000) as "no real last-seen".
    const lastSeenMs = p.LastSeen ? Date.parse(p.LastSeen) : NaN;
    const hasRealLastSeen = Number.isFinite(lastSeenMs) && new Date(lastSeenMs).getUTCFullYear() > 2000;
    const isOnline = p.Online === true || (hasRealLastSeen && now - lastSeenMs < GRACE_MS);
    if (!isOnline) continue;
    const ip = Array.isArray(p.TailscaleIPs) && p.TailscaleIPs[0] ? String(p.TailscaleIPs[0]) : null;
    // Duplicate HostName (stale + fresh peer entry): the later one wins, but an IP seen earlier is kept
    // when the later entry has none — the same end state as the old statement-per-peer sequence.
    const prev = online.get(host);
    online.set(host, {
      ip: ip ?? prev?.ip ?? null,
      lastSeen: hasRealLastSeen ? new Date(lastSeenMs).toISOString() : null,
    });
  }

  let sql;
  if (online.size === 0) {
    // Nobody online (or tailscaled sees no peers): clear the flag, touching only rows that say true/NULL.
    sql =
      'UPDATE devices SET tailscale_online = false\n' +
      ' WHERE deleted_at IS NULL AND tailscale_online IS DISTINCT FROM false;\n';
  } else {
    // Explicit casts on every cell: a NULL-only column in VALUES would otherwise resolve to text.
    const values = [...online.entries()]
      .map(
        ([host, v]) =>
          `(${q(host)}::text, ${v.ip ? q(v.ip) : 'NULL'}::text, ${v.lastSeen ? q(v.lastSeen) : 'NULL'}::timestamptz)`,
      )
      .join(',\n        ');
    sql = `UPDATE devices d
   SET tailscale_online    = (m.host IS NOT NULL),
       tailscale_ip        = CASE WHEN m.host IS NOT NULL AND m.ip IS NOT NULL THEN m.ip ELSE d.tailscale_ip END,
       tailscale_last_seen = CASE WHEN m.host IS NOT NULL THEN COALESCE(m.last_seen, now()) ELSE d.tailscale_last_seen END,
       updated_at          = CASE WHEN m.host IS NOT NULL THEN now() ELSE d.updated_at END
  FROM (
        SELECT dev.id, v.host, v.ip, v.last_seen
          FROM devices dev
          LEFT JOIN (VALUES
        ${values}
          ) AS v(host, ip, last_seen) ON dev.tailscale_hostname = v.host
         WHERE dev.deleted_at IS NULL
       ) m
 WHERE d.id = m.id
   AND (m.host IS NOT NULL OR d.tailscale_online IS DISTINCT FROM false);
`;
  }
  process.stdout.write(sql);
});
