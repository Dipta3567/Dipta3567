#!/usr/bin/env node
// Builds the live GitHub section of the profile README in the portfolio's style
// (dark navy, cyan → indigo, terminal touches):
//
//   profile/dashboard-{dark,light}.svg   stats dashboard: contributions, streak ring, 52-week chart, languages
//   profile/activity-{dark,light}.svg    terminal "git log" of the latest public commits
//   profile/city-{dark,light}.svg        animated 3D contribution city (the camera orbits on its own)
//   README.md                            the block between <!-- LIVE:REPOS:START --> and <!-- LIVE:REPOS:END -->
//
// Runs in GitHub Actions (see .github/workflows/profile-cards.yml). No dependencies: Node 20+.
//
//   GITHUB_TOKEN   token for the GraphQL API. A personal token (secret PROFILE_TOKEN) also counts
//                  private contributions; the built-in Actions token sees public work only.
//   USERNAME       GitHub login (defaults to the repository owner).
//   FIXTURE        optional path to a JSON file with already-fetched data (for local previews).
//   FORCE=1        write the files even when nothing changed.
//
// Files are only rewritten when the data changes, so the hourly run makes a commit only when
// there is something new, and the "synced" stamp shows when the data last changed.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "profile");
const STATE_FILE = join(OUT, "live-state.json");
const README = join(ROOT, "README.md");
const TZ = "Asia/Dhaka";
const STAMP = "\u0000STAMP\u0000";

const LOGIN = process.env.USERNAME || (process.env.GITHUB_REPOSITORY || "").split("/")[0] || "Dipta3567";
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";

// ───────────────────────────── fetching ─────────────────────────────

async function gql(query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "live-profile-card" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GraphQL: ${res.status} ${JSON.stringify(json.errors || json)}`);
  return json.data;
}

const REPOS_Q = `query($login:String!, $after:String) {
  user(login:$login) {
    login name createdAt
    followers { totalCount } following { totalCount }
    repositories(ownerAffiliations:OWNER, privacy:PUBLIC, first:100, after:$after, orderBy:{field:PUSHED_AT, direction:DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        name description url homepageUrl isFork stargazerCount forkCount createdAt pushedAt
        primaryLanguage { name color }
        languages(first:10, orderBy:{field:SIZE, direction:DESC}) { edges { size node { name color } } }
        defaultBranchRef { target { ... on Commit { history(first:6) { nodes {
          oid messageHeadline committedDate url author { user { login } }
        } } } } }
      }
    }
  }
}`;

const CONTRIB_Q = `query($login:String!, $from:DateTime!, $to:DateTime!) {
  user(login:$login) {
    contributionsCollection(from:$from, to:$to) {
      contributionYears
      totalCommitContributions totalIssueContributions totalPullRequestContributions
      totalPullRequestReviewContributions restrictedContributionsCount
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
    }
  }
}`;

// The public profile page's calendar includes private contributions when the profile shows them,
// even for tokens that cannot see private work. Use it to fill gaps; ignore it if it fails.
async function publicCalendar(year) {
  try {
    const res = await fetch(`https://github.com/users/${LOGIN}/contributions?from=${year}-01-01&to=${year}-12-31`, {
      headers: { "User-Agent": "live-profile-card", "X-Requested-With": "XMLHttpRequest" },
    });
    if (!res.ok) return {};
    const html = await res.text();
    const idToDate = {};
    for (const m of html.matchAll(/<td[^>]*?data-date="(\d{4}-\d{2}-\d{2})"[^>]*?id="([^"]+)"|<td[^>]*?id="([^"]+)"[^>]*?data-date="(\d{4}-\d{2}-\d{2})"/g)) {
      if (m[1]) idToDate[m[2]] = m[1];
      else idToDate[m[3]] = m[4];
    }
    const out = {};
    for (const m of html.matchAll(/<tool-tip[^>]*?for="([^"]+)"[^>]*>([^<]*)<\/tool-tip>/g)) {
      const date = idToDate[m[1]];
      if (!date) continue;
      const n = m[2].match(/^\s*(\d[\d,]*) contribution/);
      out[date] = n ? Number(n[1].replace(/,/g, "")) : 0;
    }
    return out;
  } catch {
    return {};
  }
}

async function fetchData() {
  if (!TOKEN) throw new Error("GITHUB_TOKEN is not set");
  // Repositories (paginated).
  const repos = [];
  let after = null, user;
  do {
    const d = await gql(REPOS_Q, { login: LOGIN, after });
    user = d.user;
    repos.push(...user.repositories.nodes);
    after = user.repositories.pageInfo.hasNextPage ? user.repositories.pageInfo.endCursor : null;
  } while (after);

  // Last 12 months breakdown.
  const now = new Date();
  const yearAgo = new Date(now.getTime() - 365 * 864e5);
  const last = (await gql(CONTRIB_Q, { login: LOGIN, from: yearAgo.toISOString(), to: now.toISOString() })).user.contributionsCollection;

  // Full calendar, one year at a time.
  const calendar = {};
  const addDays = (cc) => cc.contributionCalendar.weeks.forEach((w) => w.contributionDays.forEach((d) => {
    calendar[d.date] = Math.max(calendar[d.date] || 0, d.contributionCount);
  }));
  addDays(last);
  for (const y of last.contributionYears) {
    const cc = (await gql(CONTRIB_Q, { login: LOGIN, from: `${y}-01-01T00:00:00Z`, to: `${y}-12-31T23:59:59Z` })).user.contributionsCollection;
    addDays(cc);
    const pub = await publicCalendar(y);
    for (const [date, n] of Object.entries(pub)) calendar[date] = Math.max(calendar[date] || 0, n);
  }

  // Languages by bytes across own (non-fork) repositories.
  const langMap = new Map();
  for (const r of repos.filter((r) => !r.isFork)) {
    for (const e of r.languages.edges) {
      const cur = langMap.get(e.node.name) || { name: e.node.name, color: e.node.color || "#64748B", size: 0 };
      cur.size += e.size;
      langMap.set(e.node.name, cur);
    }
  }

  // Latest commits by the user in public repositories.
  const commits = [];
  for (const r of repos) {
    if (r.name.toLowerCase() === LOGIN.toLowerCase()) continue; // the profile repo itself is housekeeping
    for (const c of r.defaultBranchRef?.target?.history?.nodes || []) {
      if ((c.author?.user?.login || "").toLowerCase() !== LOGIN.toLowerCase()) continue;
      if (/^Merge (pull request|branch)/.test(c.messageHeadline)) continue;
      commits.push({ repo: r.name, oid: c.oid, message: c.messageHeadline, date: c.committedDate, url: c.url });
    }
  }
  commits.sort((a, b) => b.date.localeCompare(a.date));

  return {
    login: user.login,
    name: user.name || user.login,
    followers: user.followers.totalCount,
    following: user.following.totalCount,
    publicRepos: user.repositories.totalCount,
    stars: repos.filter((r) => !r.isFork).reduce((a, r) => a + r.stargazerCount, 0),
    forks: repos.filter((r) => !r.isFork).reduce((a, r) => a + r.forkCount, 0),
    langs: [...langMap.values()],
    year: {
      commits: last.totalCommitContributions,
      prs: last.totalPullRequestContributions,
      issues: last.totalIssueContributions,
      reviews: last.totalPullRequestReviewContributions,
      private: last.restrictedContributionsCount,
    },
    calendar,
    repos: repos.map((r) => ({
      name: r.name, description: r.description, url: r.url, homepageUrl: r.homepageUrl, isFork: r.isFork,
      stars: r.stargazerCount, createdAt: r.createdAt, pushedAt: r.pushedAt,
      language: r.primaryLanguage?.name || null, languageColor: r.primaryLanguage?.color || null,
    })),
    commits: commits.slice(0, 7),
  };
}

// ───────────────────────────── numbers ─────────────────────────────

const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addDay = (s, n) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmt = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US"));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDate = (s) => `${Number(s.slice(8, 10))} ${MONTHS[Number(s.slice(5, 7)) - 1]}`;

function computeStats(data, today) {
  const cal = data.calendar;
  const count = (d) => cal[d] || 0;

  // Current streak: today counts if active; otherwise the streak is still alive from yesterday.
  let cursor = count(today) > 0 ? today : addDay(today, -1);
  let current = 0;
  while (count(cursor) > 0) { current++; cursor = addDay(cursor, -1); }
  const streakStart = current ? addDay(cursor, 1) : null;

  // Longest streak over the whole calendar.
  const dates = Object.keys(cal).filter((d) => d <= today).sort();
  let longest = 0, run = 0, prev = null, longestEnd = null;
  for (const d of dates) {
    if (cal[d] > 0) {
      run = prev && addDay(prev, 1) === d && cal[prev] > 0 ? run + 1 : 1;
      if (run > longest) { longest = run; longestEnd = d; }
    } else run = 0;
    prev = d;
  }

  // Last 365 days, in 52 weeks ending today (+1 extra day folded into the oldest week).
  const days = [];
  for (let i = 364; i >= 0; i--) { const d = addDay(today, -i); days.push({ date: d, n: count(d) }); }
  const weeks = [];
  for (let w = 0; w < 52; w++) {
    const slice = days.slice(w === 0 ? 0 : w * 7 + 1, w * 7 + 8);
    weeks.push({ start: slice[0].date, n: slice.reduce((a, d) => a + d.n, 0) });
  }
  const yearTotal = days.reduce((a, d) => a + d.n, 0);
  const activeDays = days.filter((d) => d.n > 0).length;
  const allTime = Object.entries(cal).filter(([d]) => d <= today).reduce((a, [, n]) => a + n, 0);
  const best = days.reduce((a, d) => (d.n > a.n ? d : a), { n: 0, date: today });
  const last30 = days.slice(-30).filter((d) => d.n > 0).length;

  const weekday = [0, 0, 0, 0, 0, 0, 0];
  for (const d of days) weekday[new Date(`${d.date}T12:00:00Z`).getUTCDay()] += d.n;
  const busiestWeekday = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"][weekday.indexOf(Math.max(...weekday))];

  const totalSize = data.langs.reduce((a, l) => a + l.size, 0) || 1;
  const sorted = [...data.langs].sort((a, b) => b.size - a.size);
  const langs = sorted.slice(0, 6).map((l) => ({ ...l, pct: (l.size / totalSize) * 100 }));
  const rest = sorted.slice(6).reduce((a, l) => a + l.size, 0);
  if (rest > 0) langs.push({ name: "Other", color: "#475569", size: rest, pct: (rest / totalSize) * 100 });

  return { current, streakStart, longest, longestEnd, activeToday: count(today) > 0, weeks, yearTotal, activeDays, allTime, best, last30, busiestWeekday, langs };
}

// ───────────────────────────── drawing ─────────────────────────────

const THEMES = {
  dark: {
    bg1: "#0B1222", bg2: "#030712", panel: "#0F172A", panelOpacity: 0.72, border: "#38BDF8", borderOpacity: 0.22,
    grid: "#38BDF8", gridOpacity: 0.05, text: "#F8FAFC", body: "#CBD5E1", muted: "#94A3B8", faint: "#475569",
    cyan: "#38BDF8", indigo: "#818CF8", accent2: "#22D3EE", amber: "#FBBF24", green: "#34D399", track: "#1E293B",
  },
  light: {
    bg1: "#FFFFFF", bg2: "#EEF4FF", panel: "#FFFFFF", panelOpacity: 0.85, border: "#0369A1", borderOpacity: 0.18,
    grid: "#0369A1", gridOpacity: 0.06, text: "#0F172A", body: "#334155", muted: "#64748B", faint: "#94A3B8",
    cyan: "#0369A1", indigo: "#4F46E5", accent2: "#0891B2", amber: "#B45309", green: "#059669", track: "#E2E8F0",
  },
};

const SANS = `'Segoe UI',Inter,system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif`;
const MONO = `'JetBrains Mono','Cascadia Code',Consolas,ui-monospace,SFMono-Regular,Menlo,monospace`;
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const r1 = (n) => Math.round(n * 10) / 10;

function baseDefs(t, id) {
  return `
  <linearGradient id="${id}bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${t.bg1}"/><stop offset="1" stop-color="${t.bg2}"/></linearGradient>
  <linearGradient id="${id}brand" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${t.cyan}"/><stop offset="1" stop-color="${t.indigo}"/></linearGradient>
  <linearGradient id="${id}brandV" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.cyan}"/><stop offset="1" stop-color="${t.indigo}"/></linearGradient>
  <radialGradient id="${id}glowA" cx="0.12" cy="0" r="0.6"><stop offset="0" stop-color="${t.cyan}" stop-opacity="0.16"/><stop offset="1" stop-color="${t.cyan}" stop-opacity="0"/></radialGradient>
  <radialGradient id="${id}glowB" cx="0.95" cy="1" r="0.6"><stop offset="0" stop-color="${t.indigo}" stop-opacity="0.16"/><stop offset="1" stop-color="${t.indigo}" stop-opacity="0"/></radialGradient>
  <linearGradient id="${id}scan" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.cyan}" stop-opacity="0"/><stop offset="0.5" stop-color="${t.cyan}" stop-opacity="0.07"/><stop offset="1" stop-color="${t.cyan}" stop-opacity="0"/></linearGradient>
  <pattern id="${id}grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M24 0H0V24" fill="none" stroke="${t.grid}" stroke-opacity="${t.gridOpacity}"/></pattern>
  <filter id="${id}glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`;
}

function frame(t, id, W, H) {
  return `
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="url(#${id}bg)"/>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="url(#${id}grid)"/>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="url(#${id}glowA)"><animate attributeName="opacity" values="0.6;1;0.6" dur="7s" repeatCount="indefinite"/></rect>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="url(#${id}glowB)"><animate attributeName="opacity" values="1;0.6;1" dur="7s" repeatCount="indefinite"/></rect>
  <g clip-path="url(#${id}clip)"><rect x="0" y="-120" width="${W}" height="120" fill="url(#${id}scan)"><animate attributeName="y" values="-120;${H}" dur="9s" repeatCount="indefinite"/></rect></g>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="none" stroke="${t.border}" stroke-opacity="${t.borderOpacity}"/>`;
}

function titleBar(t, id, W, command) {
  return `
  <circle cx="28" cy="28" r="6" fill="#F87171" fill-opacity="0.85"/><circle cx="48" cy="28" r="6" fill="#FBBF24" fill-opacity="0.85"/><circle cx="68" cy="28" r="6" fill="#34D399" fill-opacity="0.85"/>
  <g font-family="${MONO}" font-size="14">
    <text x="92" y="33" fill="${t.muted}">dipta@github</text><text x="196" y="33" fill="${t.faint}">:</text><text x="206" y="33" fill="${t.cyan}">~</text><text x="218" y="33" fill="${t.faint}">$</text>
    <clipPath id="${id}type"><rect x="232" y="14" width="0" height="26"><animate attributeName="width" from="0" to="${command.length * 8.6 + 4}" dur="${(command.length * 0.035).toFixed(2)}s" begin="0.2s" fill="freeze" calcMode="discrete" keyTimes="${Array.from({ length: command.length + 1 }, (_, i) => r1(i / command.length * 1000) / 1000).join(";")}" values="${Array.from({ length: command.length + 1 }, (_, i) => r1(i * 8.6)).join(";")}"/></rect></clipPath>
    <text x="234" y="33" fill="${t.body}" clip-path="url(#${id}type)">${esc(command)}</text>
  </g>
  <g font-family="${MONO}" font-size="12">
    <rect x="${W - 372}" y="16" width="62" height="24" rx="12" fill="${t.green}" fill-opacity="0.12" stroke="${t.green}" stroke-opacity="0.45"/>
    <circle cx="${W - 357}" cy="28" r="4" fill="${t.green}"><animate attributeName="opacity" values="1;0.25;1" dur="1.6s" repeatCount="indefinite"/></circle>
    <circle cx="${W - 357}" cy="28" r="4" fill="none" stroke="${t.green}"><animate attributeName="r" values="4;10" dur="1.6s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.8;0" dur="1.6s" repeatCount="indefinite"/></circle>
    <text x="${W - 346}" y="32" fill="${t.green}" font-weight="700" letter-spacing="1">LIVE</text>
    <text x="${W - 26}" y="32" fill="${t.muted}" text-anchor="end">synced ${STAMP}</text>
  </g>
  <line x1="20" y1="54" x2="${W - 20}" y2="54" stroke="${t.border}" stroke-opacity="${t.borderOpacity}"/>`;
}

const css = (t) => `
  .rise{opacity:0;animation:rise .7s cubic-bezier(.2,.7,.2,1) forwards}
  @keyframes rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
  .fade{opacity:0;animation:fade .8s ease-out forwards}
  @keyframes fade{to{opacity:1}}
  .grow{transform-box:fill-box;transform-origin:left center;transform:scaleX(0);animation:grow 1.2s cubic-bezier(.2,.7,.2,1) forwards}
  @keyframes grow{to{transform:scaleX(1)}}
  .draw{stroke-dasharray:1;stroke-dashoffset:1;animation:draw 2.2s cubic-bezier(.45,0,.2,1) forwards}
  @keyframes draw{to{stroke-dashoffset:0}}
  .label{font:600 11px ${MONO};letter-spacing:1.6px;fill:${t.muted}}
  .big{font:800 44px ${SANS};letter-spacing:-1.5px}
  .sub{font:400 13px ${SANS};fill:${t.muted}}
  .ptitle{font:600 12px ${MONO};letter-spacing:1.4px;fill:${t.muted}}
`;

// Smooth path through points without dipping below the baseline.
function smooth(pts, base) {
  let d = `M${r1(pts[0][0])},${r1(pts[0][1])}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, Math.min(base, p1[1] + (p2[1] - p0[1]) / 6)];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, Math.min(base, p2[1] - (p3[1] - p1[1]) / 6)];
    d += ` C${r1(c1[0])},${r1(c1[1])} ${r1(c2[0])},${r1(c2[1])} ${r1(p2[0])},${r1(p2[1])}`;
  }
  return d;
}

function dashboard(data, s, theme) {
  const t = THEMES[theme], id = `d${theme[0]}`;
  const W = 1200, H = 600;

  // KPI tiles.
  const tiles = [
    { label: "CONTRIBUTIONS · 12 MO", value: fmt(s.yearTotal), sub: `${fmt(s.allTime)} since joining` },
    { label: "ACTIVE DAYS · 12 MO", value: fmt(s.activeDays), sub: `${s.last30} of the last 30 days` },
    { label: "PUBLIC REPOSITORIES", value: fmt(data.publicRepos), sub: `★ ${fmt(data.stars)} stars · ⑂ ${fmt(data.forks)} forks` },
    { label: "COMMUNITY", value: fmt(data.followers), sub: `follower${data.followers === 1 ? "" : "s"} · following ${fmt(data.following)}` },
  ];
  const tw = (W - 64 - 3 * 16) / 4;
  const tilesSvg = tiles.map((k, i) => {
    const x = 32 + i * (tw + 16);
    return `<g class="rise" style="animation-delay:${(0.35 + i * 0.12).toFixed(2)}s">
    <rect x="${x}" y="74" width="${tw}" height="110" rx="14" fill="${t.panel}" fill-opacity="${t.panelOpacity}" stroke="${t.border}" stroke-opacity="${t.borderOpacity}"/>
    <rect x="${x + 18}" y="74" width="40" height="2" rx="1" fill="url(#${id}brand)"/>
    <text x="${x + 18}" y="102" class="label">${k.label}</text>
    <text x="${x + 16}" y="148" class="big" fill="url(#${id}brand)">${k.value}</text>
    <text x="${x + 18}" y="171" class="sub">${esc(k.sub)}</text>
  </g>`;
  }).join("");

  // 52-week chart (square-root scale so quiet weeks stay visible next to busy ones).
  const cx0 = 72, cx1 = 784, cy0 = 252, cy1 = 398;
  const max = Math.max(1, ...s.weeks.map((w) => w.n));
  // Gridlines at a third and two thirds of the height (in √ space), rounded to friendly numbers.
  const nice = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
  const near = (v) => nice.reduce((a, n) => (Math.abs(n - v) < Math.abs(a - v) ? n : a), 1);
  const ticks = [...new Set([0, near(max / 9), near((max * 4) / 9), max])].filter((v) => v <= max).sort((a, b) => a - b);
  const yOf = (n) => cy1 - Math.sqrt(n / max) * (cy1 - cy0);
  const xOf = (i) => cx0 + (i / (s.weeks.length - 1)) * (cx1 - cx0);
  const pts = s.weeks.map((w, i) => [xOf(i), yOf(w.n)]);
  const line = smooth(pts, cy1);
  const area = `${line} L${cx1},${cy1} L${cx0},${cy1} Z`;
  const peakI = s.weeks.reduce((a, w, i) => (w.n > s.weeks[a].n ? i : a), 0);
  const [px, py] = pts[peakI];
  const [lx, ly] = pts[pts.length - 1];
  let lastMonth = "";
  const months = s.weeks.map((w, i) => {
    const m = MONTHS[Number(w.start.slice(5, 7)) - 1];
    if (m === lastMonth) return "";
    lastMonth = m;
    if (i > s.weeks.length - 3) return "";
    return `<text x="${r1(xOf(i))}" y="${cy1 + 20}" font-family="${MONO}" font-size="11" fill="${t.muted}">${m}</text>`;
  }).join("");
  const peakLabel = `peak ${fmt(s.weeks[peakI].n)} · wk of ${shortDate(s.weeks[peakI].start)}`;
  const plW = peakLabel.length * 6.9 + 18;
  // Keep the peak label clear of the panel title and of the latest-week dot at the right edge.
  const plX = Math.min(Math.max(px - plW / 2, cx0), cx1 - plW - 24);
  const plY = Math.max(py - 36, 240);

  const chartSvg = `
  <g class="rise" style="animation-delay:0.8s">
    <rect x="32" y="200" width="768" height="232" rx="14" fill="${t.panel}" fill-opacity="${t.panelOpacity}" stroke="${t.border}" stroke-opacity="${t.borderOpacity}"/>
    <text x="52" y="228" class="ptitle">CONTRIBUTIONS · LAST 52 WEEKS <tspan fill="${t.faint}">· per week, √ scale</tspan></text>
    ${ticks.map((v) => `<line x1="${cx0}" y1="${r1(yOf(v))}" x2="${cx1}" y2="${r1(yOf(v))}" stroke="${t.muted}" stroke-opacity="${v === 0 ? 0.35 : 0.12}" stroke-dasharray="${v === 0 ? "" : "3 5"}"/>
    <text x="${cx0 - 10}" y="${r1(yOf(v)) + 4}" font-family="${MONO}" font-size="10" fill="${t.muted}" text-anchor="end">${fmt(v)}</text>`).join("")}
    ${months}
  </g>
  <path d="${area}" fill="url(#${id}area)" class="fade" style="animation-delay:2.2s"/>
  <path d="${line}" pathLength="1" fill="none" stroke="url(#${id}brand)" stroke-width="2.5" stroke-linecap="round" class="draw" style="animation-delay:1s" filter="url(#${id}glow)"/>
  <g class="fade" style="animation-delay:2.6s">
    <line x1="${r1(px)}" y1="${r1(py)}" x2="${r1(px)}" y2="${r1(plY + 22)}" stroke="${t.indigo}" stroke-opacity="0.6" stroke-dasharray="2 3"/>
    <rect x="${r1(plX)}" y="${r1(plY)}" width="${r1(plW)}" height="22" rx="11" fill="${t.panel}" stroke="${t.indigo}" stroke-opacity="0.5"/>
    <text x="${r1(plX + plW / 2)}" y="${r1(plY + 15)}" font-family="${MONO}" font-size="11" fill="${t.body}" text-anchor="middle">${esc(peakLabel)}</text>
    <circle cx="${r1(px)}" cy="${r1(py)}" r="4" fill="${t.indigo}"/>
  </g>
  <g class="fade" style="animation-delay:3s">
    <circle cx="${r1(lx)}" cy="${r1(ly)}" r="5" fill="${t.cyan}" filter="url(#${id}glow)"/>
    <circle cx="${r1(lx)}" cy="${r1(ly)}" r="5" fill="none" stroke="${t.cyan}" stroke-width="2"><animate attributeName="r" values="5;16" dur="1.8s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.9;0" dur="1.8s" repeatCount="indefinite"/></circle>
  </g>`;

  // Streak ring: current streak measured against the longest one.
  const ringCx = 984, ringCy = 318, R = 62;
  const pct = s.longest ? Math.min(100, (s.current / s.longest) * 100) : 0;
  const record = s.current > 0 && s.current >= s.longest;
  const streakNote = s.current === 0 ? "start a new streak today" : record ? "★ personal best, still going" : s.activeToday ? "active today" : "keep it alive today";
  const ringSvg = `
  <g class="rise" style="animation-delay:0.95s">
    <rect x="816" y="200" width="352" height="232" rx="14" fill="${t.panel}" fill-opacity="${t.panelOpacity}" stroke="${t.border}" stroke-opacity="${t.borderOpacity}"/>
    <text x="836" y="228" class="ptitle">STREAK</text>
    <circle cx="${ringCx}" cy="${ringCy}" r="${R}" fill="none" stroke="${t.track}" stroke-width="10"/>
    <circle cx="${ringCx}" cy="${ringCy}" r="${R + 14}" fill="none" stroke="${t.cyan}" stroke-opacity="0.18" stroke-dasharray="2 6"><animateTransform attributeName="transform" type="rotate" from="0 ${ringCx} ${ringCy}" to="360 ${ringCx} ${ringCy}" dur="40s" repeatCount="indefinite"/></circle>
    <circle cx="${ringCx}" cy="${ringCy}" r="${R}" fill="none" stroke="url(#${id}brandV)" stroke-width="10" stroke-linecap="round" pathLength="100" stroke-dasharray="0 100" transform="rotate(-90 ${ringCx} ${ringCy})" filter="url(#${id}glow)">
      <animate attributeName="stroke-dasharray" values="0 100;${r1(pct)} 100" dur="1.6s" begin="1.2s" fill="freeze" calcMode="spline" keySplines="0.2 0.7 0.2 1"/>
    </circle>
    <text x="${ringCx}" y="${ringCy + 12}" text-anchor="middle" font-family="${SANS}" font-weight="800" font-size="46" letter-spacing="-1.5" fill="${t.text}">${s.current}</text>
    <text x="${ringCx}" y="${ringCy + 32}" text-anchor="middle" font-family="${MONO}" font-size="11" letter-spacing="1.2" fill="${t.muted}">DAY${s.current === 1 ? "" : "S"}</text>
    <g font-family="${MONO}" font-size="11.5">
      <text x="836" y="404" fill="${t.muted}">best <tspan fill="${t.body}" font-weight="700">${s.longest} day${s.longest === 1 ? "" : "s"}</tspan></text>
      <text x="1148" y="404" fill="${record ? t.amber : t.green}" text-anchor="end">${esc(streakNote)}</text>
      <text x="836" y="422" fill="${t.muted}">busiest <tspan fill="${t.body}">${shortDate(s.best.date)} · ${fmt(s.best.n)}</tspan></text>
      <text x="1148" y="422" fill="${t.muted}" text-anchor="end">most active on <tspan fill="${t.body}">${s.busiestWeekday}</tspan></text>
    </g>
  </g>`;

  // Languages bar.
  let lx0 = 52;
  const barW = 728;
  const segs = s.langs.map((l, i) => {
    const w = Math.max(2, (l.pct / 100) * barW);
    const seg = `<rect x="${r1(lx0)}" y="486" width="${r1(w)}" height="12" fill="${l.color}" class="grow" style="animation-delay:${(1.6 + i * 0.08).toFixed(2)}s"/>`;
    lx0 += w;
    return seg;
  }).join("");
  const legend = s.langs.map((l, i) => {
    const col = i % 4, row = Math.floor(i / 4);
    const x = 52 + col * 184, y = 524 + row * 22;
    return `<g class="fade" style="animation-delay:${(2 + i * 0.08).toFixed(2)}s"><circle cx="${x + 5}" cy="${y - 4}" r="5" fill="${l.color}"/><text x="${x + 16}" y="${y}" font-family="${SANS}" font-size="12.5" fill="${t.body}">${esc(l.name)} <tspan fill="${t.muted}">${l.pct < 0.1 ? "<0.1" : l.pct.toFixed(1)}%</tspan></text></g>`;
  }).join("");
  const langSvg = `
  <g class="rise" style="animation-delay:1.1s">
    <rect x="32" y="448" width="768" height="124" rx="14" fill="${t.panel}" fill-opacity="${t.panelOpacity}" stroke="${t.border}" stroke-opacity="${t.borderOpacity}"/>
    <text x="52" y="474" class="ptitle">LANGUAGES · BY CODE SIZE</text>
    <clipPath id="${id}bar"><rect x="52" y="486" width="${barW}" height="12" rx="6"/></clipPath>
    <rect x="52" y="486" width="${barW}" height="12" rx="6" fill="${t.track}"/>
    <g clip-path="url(#${id}bar)">${segs}</g>
    ${legend}
  </g>`;

  // Breakdown.
  const items = [
    ["commits", data.year.commits], ["pull requests", data.year.prs], ["issues", data.year.issues],
    ["code reviews", data.year.reviews], ["private", data.year.private], ["all-time", s.allTime],
  ];
  const brSvg = `
  <g class="rise" style="animation-delay:1.25s">
    <rect x="816" y="448" width="352" height="124" rx="14" fill="${t.panel}" fill-opacity="${t.panelOpacity}" stroke="${t.border}" stroke-opacity="${t.borderOpacity}"/>
    <text x="836" y="474" class="ptitle">LAST 12 MONTHS</text>
    ${items.map(([k, v], i) => {
      const x = 836 + (i % 3) * 110, y = 506 + Math.floor(i / 3) * 40;
      return `<text x="${x}" y="${y}" font-family="${SANS}" font-weight="700" font-size="22" fill="${i === 5 ? t.indigo : t.text}">${fmt(v)}</text><text x="${x}" y="${y + 16}" font-family="${MONO}" font-size="10.5" fill="${t.muted}">${k}</text>`;
    }).join("")}
  </g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="${id}t ${id}d">
<title id="${id}t">GitHub activity dashboard for ${esc(data.login)}</title>
<desc id="${id}d">${fmt(s.yearTotal)} contributions in the last 12 months (${fmt(s.allTime)} all time), ${s.activeDays} active days, current streak ${s.current} days, longest streak ${s.longest} days, ${fmt(data.publicRepos)} public repositories. Top languages: ${s.langs.slice(0, 4).map((l) => `${l.name} ${l.pct.toFixed(1)}%`).join(", ")}.</desc>
<style>${css(t)}</style>
<defs>${baseDefs(t, id)}
  <clipPath id="${id}clip"><rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18"/></clipPath>
  <linearGradient id="${id}area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.cyan}" stop-opacity="0.35"/><stop offset="1" stop-color="${t.indigo}" stop-opacity="0.02"/></linearGradient>
</defs>
${frame(t, id, W, H)}
${titleBar(t, id, W, "gh stats --live --since=12mo")}
${tilesSvg}
${chartSvg}
${ringSvg}
${langSvg}
${brSvg}
</svg>
`;
}

function activity(data, theme) {
  const t = THEMES[theme], id = `a${theme[0]}`;
  const W = 1200;
  const rows = data.commits.slice(0, 7);
  const H = 128 + Math.max(rows.length, 1) * 34 + 48;
  const dt = (iso) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
    return `${p.day} ${p.month} ${p.hour}:${p.minute}`;
  };
  const repoW = Math.min(30, Math.max(12, ...rows.map((r) => r.repo.length))) ;
  const xHash = 52, xDate = 140, xRepo = 268, xMsg = xRepo + repoW * 8.4 + 22;
  const maxMsg = Math.floor((W - 44 - xMsg) / 8.4);
  const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

  const lines = rows.length ? rows.map((c, i) => {
    const y = 132 + i * 34;
    const delay = (1.6 + i * 0.22).toFixed(2);
    return `<g class="rise" style="animation-delay:${delay}s">
    ${i % 2 === 0 ? `<rect x="32" y="${y - 22}" width="${W - 64}" height="32" rx="8" fill="${t.panel}" fill-opacity="${t.panelOpacity * 0.7}"/>` : ""}
    <circle cx="${xHash - 10}" cy="${y - 5}" r="3.5" fill="${i === 0 ? t.green : t.indigo}"/>
    <text x="${xHash}" y="${y}" fill="${t.amber}">${c.oid.slice(0, 7)}</text>
    <text x="${xDate}" y="${y}" fill="${t.muted}">${dt(c.date)}</text>
    <text x="${xRepo}" y="${y}" fill="${t.cyan}" font-weight="700">${esc(cut(c.repo, repoW))}</text>
    <text x="${r1(xMsg)}" y="${y}" fill="${t.body}">${esc(cut(c.message, maxMsg))}</text>
  </g>`;
  }).join("") : `<text x="52" y="132" fill="${t.muted}" class="rise" style="animation-delay:1.6s">no public commits yet</text>`;
  const endY = 132 + Math.max(rows.length, 1) * 34 + 6;
  const endDelay = (1.6 + rows.length * 0.22 + 0.2).toFixed(2);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="${id}t ${id}d">
<title id="${id}t">Latest public commits by ${esc(data.login)}</title>
<desc id="${id}d">${rows.map((c) => `${c.repo}: ${esc(c.message)}`).join("; ")}</desc>
<style>${css(t)}</style>
<defs>${baseDefs(t, id)}<clipPath id="${id}clip"><rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18"/></clipPath></defs>
${frame(t, id, W, H)}
${titleBar(t, id, W, `git log --author=${data.login} --all -n ${rows.length || 7}`)}
<g font-family="${MONO}" font-size="11" letter-spacing="1.4" fill="${t.faint}" class="fade" style="animation-delay:1.3s">
  <text x="${xHash}" y="86">COMMIT</text><text x="${xDate}" y="86">WHEN (GMT+6)</text><text x="${xRepo}" y="86">REPOSITORY</text><text x="${r1(xMsg)}" y="86">MESSAGE</text>
</g>
<g font-family="${MONO}" font-size="14">${lines}</g>
<g font-family="${MONO}" font-size="14" class="fade" style="animation-delay:${endDelay}s">
  <text x="${xHash - 14}" y="${endY + 14}" fill="${t.faint}">$</text>
  <rect x="${xHash + 2}" y="${endY}" width="9" height="18" fill="${t.cyan}"><animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.5;0.5;1" dur="1.1s" repeatCount="indefinite"/></rect>
</g>
</svg>
`;
}

// Repositories created or pushed in the last 90 days, skipping any the README already features.
function reposBlock(data, featured, now) {
  const since = new Date(now.getTime() - 90 * 864e5).toISOString();
  const fresh = data.repos
    .filter((r) => !r.isFork && r.name.toLowerCase() !== data.login.toLowerCase() && !featured.has(r.name.toLowerCase()))
    .filter((r) => r.createdAt >= since || r.pushedAt >= since)
    .sort((a, b) => b.pushedAt.localeCompare(a.pushedAt))
    .slice(0, 6);
  if (!fresh.length) {
    return `<p><sub>Everything shipped in the last 90 days is featured above ↑ &nbsp;·&nbsp; new repositories show up here on their own within the hour.</sub></p>`;
  }
  const cell = (r) => {
    const meta = [r.language && `<code>${esc(r.language)}</code>`, r.stars ? `★ ${r.stars}` : null, `updated ${shortDate(r.pushedAt.slice(0, 10))} ${r.pushedAt.slice(0, 4)}`].filter(Boolean).join(" · ");
    const demo = r.homepageUrl ? ` · <a href="${esc(r.homepageUrl)}">live demo</a>` : "";
    return `    <td width="33%" valign="top">
      <a href="${esc(r.url)}"><b>${esc(r.name)}</b></a><br />
      <sub>${meta}${demo}</sub>
      <p>${esc(r.description || "")}</p>
    </td>`;
  };
  const rows = [];
  for (let i = 0; i < fresh.length; i += 3) rows.push(`  <tr>\n${fresh.slice(i, i + 3).map(cell).join("\n")}\n  </tr>`);
  return `<table>\n${rows.join("\n")}\n</table>`;
}

// ───────────────────────────── 3D city ─────────────────────────────
// The last 53 weeks as an isometric city: one block per day, height by contributions
// (square-root scale), coloured on the portfolio's cyan → indigo ramp. GitHub shows README
// images without scripts or hover, so the 3D motion is built in: every face carries a SMIL
// <animate> of its corner points, and the camera swings slowly around the city, back and forth.
// The camera never leaves one quarter of the circle, so the drawing order stays correct.

const CITY = {
  dark: { empty: "#1E293B", ramp: ["#0C4A6E", "#0284C7", "#38BDF8", "#818CF8"], edge: "#030712", today: "#FBBF24", sides: [0.72, 0.52] },
  light: { empty: "#E2E8F0", ramp: ["#BAE6FD", "#38BDF8", "#0284C7", "#4F46E5"], edge: "#FFFFFF", today: "#B45309", sides: [0.86, 0.7] },
};

function shade(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v * k));
  return `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function city3d(data, s, today, theme) {
  const t = THEMES[theme], c = CITY[theme], id = `c${theme[0]}`;
  const W = 1200, H = 600;
  const cal = data.calendar;

  // Grid: 53 columns of Sunday→Saturday weeks, the last one holding today (GMT+6 calendar day).
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  const start = addDay(today, -dow - 52 * 7);
  const cells = [];
  for (let w = 0; w < 53; w++) for (let d = 0; d < 7; d++) {
    const date = addDay(start, w * 7 + d);
    if (date > today) continue;
    cells.push({ x: w, y: d, date, n: cal[date] || 0 });
  }
  const counts = cells.map((q) => q.n).filter((n) => n > 0).sort((a, b) => a - b);
  const max = counts.length ? counts[counts.length - 1] : 1;
  const q = (p) => counts[Math.min(counts.length - 1, Math.floor(p * counts.length))] || 1;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const level = (n) => (n <= 0 ? -1 : n <= cuts[0] ? 0 : n <= cuts[1] ? 1 : n <= cuts[2] ? 2 : 3);
  const ZMAX = 118, ZMIN = 7;
  const height = (n) => (n <= 0 ? 0 : ZMIN + (ZMAX - ZMIN) * Math.sqrt(n / max));

  // Camera: azimuth swings 16° ↔ 40° (eased by a sine), fixed 35° elevation, pivot at the city's centre.
  const K = 12, DUR = 16;
  const thetas = Array.from({ length: K }, (_, k) => ((28 + 12 * Math.sin((2 * Math.PI * k) / K)) * Math.PI) / 180);
  const S = 19, TILT = Math.sin((35 * Math.PI) / 180), CX = W / 2 - 10, CY = 352;
  const proj = (X, Y, Z, th) => {
    const x = X - 26.5, y = Y - 3.5;
    const u = x * Math.cos(th) - y * Math.sin(th), v = x * Math.sin(th) + y * Math.cos(th);
    return [r1(CX + u * S), r1(CY + v * S * TILT - Z)];
  };
  const face = (pts) => {
    const frames = thetas.map((th) => pts.map(([X, Y, Z]) => proj(X, Y, Z, th).join(",")).join(" "));
    frames.push(frames[0]);
    return { first: frames[0], values: frames.join(";") };
  };
  const anim = (f) => `<animate attributeName="points" values="${f.values}" dur="${DUR}s" repeatCount="indefinite"/>`;
  const poly = (pts, fill, extra = "") => {
    const f = face(pts);
    return `<polygon points="${f.first}" fill="${fill}"${extra}>${anim(f)}</polygon>`;
  };

  // Back to front: increasing week, then increasing weekday (valid for every azimuth in 0°–90°).
  const G = 0.12;
  const body = [];
  let todayTop = "";
  for (const cell of cells) {
    const x0 = cell.x + G, x1 = cell.x + 1 - G, y0 = cell.y + G, y1 = cell.y + 1 - G;
    const lv = level(cell.n), h = height(cell.n);
    const top = lv < 0 ? c.empty : c.ramp[lv];
    if (h > 0) {
      body.push(poly([[x1, y0, 0], [x1, y1, 0], [x1, y1, h], [x1, y0, h]], shade(top, c.sides[0])));
      body.push(poly([[x0, y1, 0], [x1, y1, 0], [x1, y1, h], [x0, y1, h]], shade(top, c.sides[1])));
    }
    const topPts = [[x0, y0, h], [x1, y0, h], [x1, y1, h], [x0, y1, h]];
    body.push(poly(topPts, top, lv < 0 ? ` fill-opacity="${theme === "dark" ? 0.75 : 0.9}"` : ""));
    if (cell.date === today) {
      const f = face(topPts);
      todayTop = `<polygon points="${f.first}" fill="none" stroke="${c.today}" stroke-width="2.2" stroke-linejoin="round">${anim(f)}<animate attributeName="stroke-opacity" values="1;0.25;1" dur="1.6s" repeatCount="indefinite"/></polygon>`;
    }
  }

  // Month labels along the front edge.
  const months = [];
  let lastMonth = "";
  for (let w = 0; w < 53; w++) {
    const date = addDay(start, w * 7);
    const m = date.slice(5, 7);
    if (m !== lastMonth && w > 0) {
      const ps = thetas.map((th) => { const p = proj(w + 0.2, 7.9, 0, th); return [p[0], r1(p[1] + 12)]; });
      ps.push(ps[0]);
      months.push(`<text x="${ps[0][0]}" y="${ps[0][1]}" font-family="${MONO}" font-size="11" fill="${t.muted}">${MONTHS[Number(m) - 1]}<animate attributeName="x" values="${ps.map((p) => p[0]).join(";")}" dur="${DUR}s" repeatCount="indefinite"/><animate attributeName="y" values="${ps.map((p) => p[1]).join(";")}" dur="${DUR}s" repeatCount="indefinite"/></text>`);
    }
    lastMonth = m;
  }

  // Stats (top right) and legend (bottom left) sit in the corners the diagonal city leaves free.
  const stats = [
    ["CONTRIBUTIONS · 12 MO", fmt(s.yearTotal), t.text],
    ["ACTIVE DAYS · 12 MO", fmt(s.activeDays), t.text],
    ["BUSIEST DAY", s.best.n ? `${shortDate(s.best.date)} · ${s.best.n}` : "—", t.text],
    ["CURRENT STREAK", `${s.current} day${s.current === 1 ? "" : "s"}`, s.activeToday ? t.amber : t.text],
  ];
  const statsSvg = stats.map(([k, v, col], i) => {
    const x = 846 + (i % 2) * 168, y = 96 + Math.floor(i / 2) * 64;
    return `<text x="${x}" y="${y}" class="label">${k}</text><text x="${x - 1}" y="${y + 30}" font-family="${SANS}" font-weight="800" font-size="26" fill="${i === 0 ? `url(#${id}brand)` : col}">${esc(v)}</text>`;
  }).join("");
  const sw = [c.empty, ...c.ramp];
  const legend = `<text x="40" y="${H - 34}" font-family="${MONO}" font-size="11" fill="${t.muted}">less</text>${sw.map((col, i) => `<rect x="${78 + i * 20}" y="${H - 45}" width="14" height="14" rx="3" fill="${col}"/>`).join("")}<text x="${84 + sw.length * 20}" y="${H - 34}" font-family="${MONO}" font-size="11" fill="${t.muted}">more</text>
  <text x="40" y="${H - 58}" font-family="${MONO}" font-size="11" fill="${t.faint}">${shortDate(start)} ${start.slice(0, 4)} → ${shortDate(today)} ${today.slice(0, 4)} · GMT+6</text>
  <circle cx="300" cy="${H - 38}" r="5" fill="none" stroke="${c.today}" stroke-width="2"><animate attributeName="stroke-opacity" values="1;0.25;1" dur="1.6s" repeatCount="indefinite"/></circle><text x="312" y="${H - 34}" font-family="${MONO}" font-size="11" fill="${t.muted}">today</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="${id}t ${id}d">
<title id="${id}t">3D contribution city for ${esc(data.login)}</title>
<desc id="${id}d">The last 53 weeks of GitHub contributions as an animated 3D city, one block per day: ${fmt(s.yearTotal)} contributions in the last 12 months on ${s.activeDays} active days, busiest day ${s.best.n ? `${shortDate(s.best.date)} with ${s.best.n}` : "none"}, current streak ${s.current} days.</desc>
<style>${css(t)}</style>
<defs>${baseDefs(t, id)}
  <clipPath id="${id}clip"><rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18"/></clipPath>
</defs>
${frame(t, id, W, H)}
${titleBar(t, id, W, "gh contrib --3d --orbit --since=53wk")}
<g class="rise" style="animation-delay:0.3s">${statsSvg}</g>
<g class="fade" style="animation-delay:0.5s" stroke="${c.edge}" stroke-opacity="0.35" stroke-width="0.6" stroke-linejoin="round">${body.join("")}</g>
<g class="fade" style="animation-delay:0.9s">${todayTop}${months.join("")}</g>
<g class="fade" style="animation-delay:0.7s">${legend}</g>
</svg>
`;
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const data = process.env.FIXTURE ? JSON.parse(readFileSync(process.env.FIXTURE, "utf8")) : await fetchData();
  const now = process.env.NOW ? new Date(process.env.NOW) : new Date();
  const today = ymd(now);
  const s = computeStats(data, today);

  const files = {
    "dashboard-dark.svg": dashboard(data, s, "dark"),
    "dashboard-light.svg": dashboard(data, s, "light"),
    "activity-dark.svg": activity(data, "dark"),
    "activity-light.svg": activity(data, "light"),
    "city-dark.svg": city3d(data, s, today, "dark"),
    "city-light.svg": city3d(data, s, today, "light"),
  };
  const readmeNow = existsSync(README) ? readFileSync(README, "utf8") : "";
  const outsideBlock = readmeNow.replace(/<!-- LIVE:REPOS:START -->[\s\S]*?<!-- LIVE:REPOS:END -->/, "");
  const featured = new Set([...outsideBlock.matchAll(new RegExp(`github\\.com/${data.login}/([A-Za-z0-9._-]+)`, "gi"))].map((m) => m[1].toLowerCase()));
  const block = reposBlock(data, featured, now);

  const hash = createHash("sha256").update(JSON.stringify([files, block])).digest("hex").slice(0, 16);
  const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
  if (state.hash === hash && !process.env.FORCE) {
    console.log(`No change since ${state.syncedAt}; nothing written.`);
    return;
  }

  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now).map((x) => [x.type, x.value]));
  const stamp = `${p.day} ${p.month} ${p.year} · ${p.hour}:${p.minute} GMT+6`;

  mkdirSync(OUT, { recursive: true });
  for (const [name, svg] of Object.entries(files)) writeFileSync(join(OUT, name), svg.split(STAMP).join(stamp));
  writeFileSync(STATE_FILE, `${JSON.stringify({ hash, syncedAt: now.toISOString() }, null, 2)}\n`);

  if (block && existsSync(README)) {
    const readme = readFileSync(README, "utf8");
    const re = /(<!-- LIVE:REPOS:START -->)[\s\S]*?(<!-- LIVE:REPOS:END -->)/;
    if (re.test(readme)) {
      const next = readme.replace(re, `$1\n${block}\n$2`);
      if (next !== readme) writeFileSync(README, next);
    }
  }
  console.log(`Wrote live cards (${s.yearTotal} contributions / 12 mo, streak ${s.current}/${s.longest}) at ${stamp}.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
