// Posts last month's uptime to Discord: how each app did, the longest
// outage and what caused it. Run by .github/workflows/monthly-report.yml.
//
// The downtime maths is the status page's own (scripts/common.js, loaded
// below), so the numbers always match what the page shows.
//
// Env: MONTH     "YYYY-MM" (NZ time); empty = the month before this one
//      DRY_RUN   "true" prints the message instead of posting it
//      GH_TOKEN, GH_REPO, DISCORD_WEBHOOK_URL
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const TIME_ZONE = 'Pacific/Auckland';
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', file), 'utf8'));

const common = vm.runInNewContext(
  `${fs.readFileSync(path.join(ROOT, 'scripts', 'common.js'), 'utf8')}
  ;({ parseZonedDateTime, getMonitoringStart, isMaintenance, getDowntimeMs, calculateUptimePercent, resolveIssueInterval, formatDuration })`,
  // It also hooks up a tooltip on the page, which there isn't one of here.
  { Date, Intl, Map, URLSearchParams, console, window: { addEventListener() {} } }
);

function monthToReport(now) {
  if (process.env.MONTH) {
    const given = process.env.MONTH.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
    if (!given) throw new Error(`MONTH should look like 2026-12, not "${process.env.MONTH}"`);
    return [Number(given[1]), Number(given[2])];
  }
  const [year, month] = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit' })
    .format(now).split('-').map(Number);
  return month === 1 ? [year - 1, 12] : [year, month - 1];
}

async function github(query) {
  const res = await fetch(`https://api.github.com/repos/${process.env.GH_REPO}/${query}`, {
    headers: { Accept: 'application/vnd.github+json', ...(process.env.GH_TOKEN && { Authorization: `Bearer ${process.env.GH_TOKEN}` }) },
  });
  if (!res.ok) throw new Error(`GitHub API responded with ${res.status}`);
  return res.json();
}

async function fetchIssues() {
  const issues = [];
  for (let page = 1; ; page++) {
    const batch = await github(`issues?state=all&per_page=100&page=${page}`);
    issues.push(...batch.filter((issue) => !issue.pull_request));
    if (batch.length < 100) return issues;
  }
}

// Whether a person wrote anything about an outage. Without that, its AI
// summary only repeats the checks' own text and says nothing about a cause.
// The checks' comments (see status-check.yml) come from the owner's token,
// so they're told apart by how they start, not by who posted them.
async function hasHumanNotes(issue) {
  if (!issue.labels.some((label) => label.name === 'auto-outage')) return true;
  const comments = await github(`issues/${issue.number}/comments?per_page=100`);
  return comments.some((comment) => !/^(Closed at \d|✅ As of \d)/.test(comment.body || ''));
}

// Never rounds a month with downtime up to a clean 100%.
function percent(value, downMs) {
  const text = value.toFixed(2);
  return `${text === '100.00' ? (downMs > 0 ? '99.99' : '100') : text}%`;
}

async function buildReport(issues, year, month, now) {
  const apps = readJson('apps.json');
  const startDates = readJson('monitoring-start.json');
  const summaries = readJson('issue-summaries.json');
  const zoned = (y, m) => common.parseZonedDateTime(`${y}-${String(m).padStart(2, '0')}-01 00:00`, TIME_ZONE);
  const from = zoned(year, month);
  const to = new Date(Math.min(month === 12 ? zoned(year + 1, 1) : zoned(year, month + 1), now));
  const labelsOf = (issue) => issue.labels.map((label) => label.name.toLowerCase());

  const rows = Object.keys(apps).map((id) => {
    const start = new Date(Math.max(from, common.getMonitoringStart(id, startDates)));
    if (start >= to) return null; // not watched yet that month
    const own = issues.filter((issue) => labelsOf(issue).includes(id));
    return {
      name: apps[id].name,
      uptime: common.calculateUptimePercent(own, start, to, id),
      down: common.getDowntimeMs(own, start, to, id),
    };
  }).filter(Boolean);
  if (!rows.length) return null;

  const maintenance = issues.filter(common.isMaintenance);
  const outages = issues.filter((issue) => !common.isMaintenance(issue)).map((issue) => {
    const hit = Object.keys(apps).filter((id) => labelsOf(issue).includes(id)).map((id) => ({
      id,
      ms: common.getDowntimeMs([issue, ...maintenance.filter((m) => labelsOf(m).includes(id))], from, to, id),
    })).filter((app) => Math.round(app.ms / 60000) > 0);
    return { issue, names: hit.map((app) => apps[app.id].name), ms: Math.max(0, ...hit.map((app) => app.ms)) };
  }).filter((outage) => outage.ms > 0).sort((a, b) => b.ms - a.ms);

  const title = new Intl.DateTimeFormat('en-NZ', { timeZone: TIME_ZONE, month: 'long', year: 'numeric' }).format(from);
  const average = rows.reduce((sum, row) => sum + row.uptime, 0) / rows.length;
  const anyDown = rows.some((row) => row.down > 0);
  const lines = [`📊 **${title} uptime: ${percent(average, anyDown ? 1 : 0)}** across ${rows.length} app${rows.length === 1 ? '' : 's'}`];

  const isDown = (row) => Math.round(row.down / 60000) > 0;
  rows.filter(isDown).sort((a, b) => a.uptime - b.uptime)
    .forEach((row) => lines.push(`- ${row.name}: ${percent(row.uptime, row.down)} (down ${common.formatDuration(row.down)})`));
  const perfect = rows.filter((row) => !isDown(row)).map((row) => row.name);
  if (perfect.length) lines.push(`- No downtime: ${perfect.join(', ')}`);

  if (outages.length) {
    const { issue, names, ms } = outages[0];
    const when = new Intl.DateTimeFormat('en-NZ', { timeZone: TIME_ZONE, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
      .format(common.resolveIssueInterval(issue, to)[0]);
    lines.push('', `**Longest of ${outages.length} outage${outages.length === 1 ? '' : 's'}:** ${names.join(', ')}, ${common.formatDuration(ms)} from ${when}${issue.state === 'open' ? ' (still open)' : ''}`);
    const summary = (await hasHumanNotes(issue) ? summaries[issue.number] || '' : '')
      .replace(/\s*\(Summarised by AI[^)]*\)\s*$/, '')
      .replace(/^Here's [^\n]*:\s*\n+/, '');
    lines.push(summary ? `**Cause (AI summary):** ${summary}` : '**Cause:** not written down.', `<${issue.html_url}>`);
  } else {
    lines.push('', 'No outages all month. 🎉');
  }
  lines.push('', '<https://status.isaacmason.co.nz/history.html>');
  const text = lines.join('\n');
  return text.length > 2000 ? `${text.slice(0, 1999)}…` : text; // Discord's limit
}

async function main() {
  const now = new Date();
  const [year, month] = monthToReport(now);
  const content = await buildReport(await fetchIssues(), year, month, now);
  if (!content) {
    console.log('Nothing was being watched that month.');
    return;
  }
  console.log(content);
  if (process.env.DRY_RUN === 'true') return;
  const res = await fetch(process.env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) throw new Error(`Discord responded with ${res.status}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
