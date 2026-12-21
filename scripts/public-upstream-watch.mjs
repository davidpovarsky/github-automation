#!/usr/bin/env node
/**
 * Public Upstream & Fork Watch (Read-Only on Forks, Public Repos ONLY)
 *
 * Security & Privacy Boundary:
 *   - Scans STRICTLY public (`private === false`) non-archived forks owned by OWNER.
 *   - NEVER reads, references, or logs any private repository, secret, or internal server.
 *   - Writes summary to GITHUB_STEP_SUMMARY and updates a single tracking issue in this public repo.
 *   - Uses zero GitHub Actions Artifact storage.
 */
import fs from "node:fs";

const OWNER = process.env.WATCH_OWNER || "davidpovarsky";
const TARGET_REPO = process.env.GITHUB_REPOSITORY || `${OWNER}/github-automation`;
const TOKEN = process.env.GITHUB_TOKEN || "";
const ISSUE_TITLE = "[Upstream Watch] מעקב פורקים ציבוריים מול מאגרי ההורים";

const HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "itorah-public-upstream-watch",
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

async function gh(path, options = {}) {
  const url = path.startsWith("http") ? path : `https://api.github.com/${path}`;
  const res = await fetch(url, {
    ...options,
    headers: { ...HEADERS, ...(options.headers || {}) },
  });
  if (!res.ok) {
    return null;
  }
  return res.json();
}

async function listAllPublicForks() {
  const forks = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await gh(
      `users/${OWNER}/repos?type=owner&sort=pushed&per_page=100&page=${page}`
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const r of batch) {
      // HARD PRIVACY GATE: public, non-archived forks ONLY
      if (r.private !== false || r.archived === true || r.fork !== true) continue;
      forks.push(r);
    }
    if (batch.length < 100) break;
  }
  return forks;
}

async function inspectFork(repoSummary) {
  const name = repoSummary.name;
  const full = await gh(`repos/${OWNER}/${name}`);
  if (!full || full.private !== false || !full.parent || full.parent.private !== false) {
    return null;
  }
  const parentFull = full.parent.full_name;
  const parentDef = full.parent.default_branch || "main";
  const myDef = full.default_branch || "main";

  const [parentBranch, latestRelease, cmpDef, myBranches, defTree] = await Promise.all([
    gh(`repos/${parentFull}/branches/${encodeURIComponent(parentDef)}`),
    gh(`repos/${parentFull}/releases/latest`),
    gh(`repos/${parentFull}/compare/${encodeURIComponent(parentDef)}...${OWNER}:${encodeURIComponent(myDef)}`),
    gh(`repos/${OWNER}/${name}/branches?per_page=30`),
    gh(`repos/${OWNER}/${name}/git/trees/${encodeURIComponent(myDef)}`),
  ]);

  const parentLastDate = (parentBranch?.commit?.commit?.committer?.date || "").slice(0, 10) || "-";
  const relTag = latestRelease?.tag_name || "";
  const relDate = (latestRelease?.published_at || "").slice(0, 10);
  const behindDef = typeof cmpDef?.behind_by === "number" ? cmpDef.behind_by : null;
  const aheadDef = typeof cmpDef?.ahead_by === "number" ? cmpDef.ahead_by : null;

  // Check newest non-sync/non-dependabot branch if different from default
  let activeBranch = myDef;
  let behindActive = behindDef;
  if (Array.isArray(myBranches)) {
    const candidate = myBranches.find(
      (b) =>
        b.name !== myDef &&
        !b.name.startsWith("sync/") &&
        !b.name.startsWith("dependabot/")
    );
    if (candidate) {
      const cmpAct = await gh(
        `repos/${parentFull}/compare/${encodeURIComponent(parentDef)}...${OWNER}:${encodeURIComponent(candidate.name)}`
      );
      if (typeof cmpAct?.behind_by === "number") {
        activeBranch = candidate.name;
        behindActive = cmpAct.behind_by;
      }
    }
  }

  const rootNames = new Set((defTree?.tree || []).map((x) => x.path));
  const hasLicense = [...rootNames].some((p) => /^(license|copying)/i.test(p));
  const hasForkDoc = rootNames.has("UPSTREAM_FORK.md");
  const hasAtlas = rootNames.has("CODE_ATLAS.md");
  const hasArchive = rootNames.has("EVIDENCE_ARCHIVE.md");
  const hasGuard = (await gh(`repos/${OWNER}/${name}/contents/.github/workflows/evidence-hygiene-guard.yml`)) !== null;

  return {
    name,
    pushedAt: (full.pushed_at || "").slice(0, 10),
    parentFull,
    parentDef,
    parentLastDate,
    release: relTag ? `${relTag} (${relDate})` : "-",
    myDef,
    activeBranch,
    behindDef,
    aheadDef,
    behindActive,
    hasLicense,
    hasForkDoc,
    hasAtlas,
    hasArchive,
    hasGuard,
  };
}

async function mapPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

function buildMarkdown(rows) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const activeRows = rows.filter(Boolean).sort((a, b) => {
    const da = a.parentLastDate || "";
    const db = b.parentLastDate || "";
    if (db !== da) return db.localeCompare(da);
    return (b.behindDef || 0) - (a.behindDef || 0);
  });

  const behindCount = activeRows.filter((r) => (r.behindDef || 0) > 0).length;
  const freshUpstreams = activeRows.filter((r) => r.parentLastDate >= new Date(Date.now() - 14 * 86400e3).toISOString().slice(0, 10)).length;
  const withForkDoc = activeRows.filter((r) => r.hasForkDoc).length;
  const withGuard = activeRows.filter((r) => r.hasGuard).length;
  const withAtlas = activeRows.filter((r) => r.hasAtlas).length;

  const lines = [
    `# מעקב פורקים ציבוריים מול מאגרי ההורים (Public Upstream Watch)`,
    "",
    `- **עודכן (UTC):** \`${now}\``,
    `- **היקף:** \`${activeRows.length}\` פורקים **ציבוריים בלבד** של \`${OWNER}\` (אפס גישה למאגרים פרטיים, אפס שימוש ב־Artifacts)`,
    `- **סיכום מהיר:** \`${behindCount}\` פורקים מפגרים אחרי ההורה · \`${freshUpstreams}\` הורים התעדכנו ב־14 הימים האחרונים · \`${withGuard}/${activeRows.length}\` עם Guard · \`${withAtlas}/${activeRows.length}\` עם \`CODE_ATLAS.md\` · \`${withForkDoc}/${activeRows.length}\` עם \`UPSTREAM_FORK.md\``,
    "",
    "## סטטוס עדכוני הורים ותיעוד פורקים",
    "",
    "| פורק ציבורי | מאגר הורה (Upstream) | עדכון אחרון בהורה | Release אחרון | פיגור (ראשי) | תיעוד/בקרה |",
    "|---|---|---|---|---:|---|",
  ];

  for (const r of activeRows) {
    const flags = [
      r.hasLicense ? "LIC✅" : "LIC❌",
      r.hasForkDoc ? "FORK✅" : "FORK⚠️",
      r.hasAtlas ? "ATLAS✅" : "ATLAS⚠️",
      r.hasGuard ? "GUARD✅" : "GUARD⚠️",
    ].join(" ");
    const behindStr = r.behindDef === null ? "?" : r.behindDef === 0 ? "0 ✅" : `**${r.behindDef}**`;
    lines.push(
      `| [\`${r.name}\`](https://github.com/${OWNER}/${r.name}) | [\`${r.parentFull}\`](https://github.com/${r.parentFull}) | \`${r.parentLastDate}\` | ${r.release} | ${behindStr} | ${flags} |`
    );
  }

  lines.push(
    "",
    "_הערה: סריקה זו פועלת לקריאה בלבד על מאגרים ציבוריים בלבד. מאגרים פרטיים וסריקות אבטחה מנוטרים בנפרד בתשתית הפרטית (`dependency-watch`)._"
  );
  return lines.join("\n") + "\n";
}

async function upsertTrackingIssue(markdown) {
  if (!TOKEN || process.env.UPDATE_TRACKING_ISSUE === "false") return;
  const [owner, repo] = TARGET_REPO.split("/");
  const issues = await gh(`repos/${owner}/${repo}/issues?state=open&per_page=50`);
  const existing = Array.isArray(issues) ? issues.find((i) => i.title === ISSUE_TITLE) : null;
  if (existing) {
    await gh(`repos/${owner}/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: markdown }),
    });
    console.log(`Updated tracking issue #${existing.number}`);
  } else {
    const created = await gh(`repos/${owner}/${repo}/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: ISSUE_TITLE, body: markdown }),
    });
    if (created?.number) {
      console.log(`Created tracking issue #${created.number}`);
    }
  }
}

async function main() {
  const forks = await listAllPublicForks();
  console.log(`Discovered ${forks.length} public non-archived forks for ${OWNER}`);
  const rows = await mapPool(forks, 6, inspectFork);
  const md = buildMarkdown(rows);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md, "utf8");
  }
  await upsertTrackingIssue(md);
  console.log("Public upstream watch completed cleanly.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
