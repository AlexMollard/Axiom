// Read-only summary of deliberate memory use per source from a running Axiom server's /api/activity.
// Usage: node scripts/activity-report.mjs [--since <iso>] [--until <iso>] [--port 4318]
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, all) => i % 2 ? pairs : [...pairs, [value.replace(/^--/, ''), all[i + 1]]], []));
const query = new URLSearchParams(Object.entries({since: args.since, until: args.until}).filter(([, value]) => value));
const response = await fetch(`http://127.0.0.1:${args.port || 4318}/api/activity?${query}`);
if (!response.ok) throw new Error(`Activity request failed: ${response.status}`);
const {events, truncated} = await response.json();
const rows = {};
for (const event of events) {
  const row = rows[event.source] ||= {sessions: 0, searches: new Set(), reads: 0, writes: 0, excerpts: 0, context: 0};
  // Owner/Policies.md context marks a Claude/Copilot session start or an omp agent turn; excerpts are logged per returned item, so one search is one timestamp.
  if (event.kind === 'context') { row.context++; if (event.path === 'Owner/Policies.md') row.sessions++; }
  else if (event.kind === 'excerpt') { row.excerpts++; row.searches.add(event.at); }
  else if (event.kind === 'read') row.reads++;
  else if (event.kind === 'write') row.writes++;
}
const per = (count, sessions) => sessions ? (count / sessions).toFixed(2) : '-';
console.log(`window ${events[0]?.at ?? '-'} .. ${events.at(-1)?.at ?? '-'} · ${events.length} events${truncated ? ' (TRUNCATED)' : ''}`);
console.table(Object.fromEntries(Object.entries(rows).map(([source, row]) => [source, {
  sessions: row.sessions, searches: row.searches.size, reads: row.reads, writes: row.writes,
  'searches/session': per(row.searches.size, row.sessions), 'reads/session': per(row.reads, row.sessions), 'writes/session': per(row.writes, row.sessions),
}])));
