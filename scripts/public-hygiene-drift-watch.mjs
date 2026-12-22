#!/usr/bin/env node
/**
 * Public Hygiene, Code Atlas & Fork Provenance Drift Watch (Public Repos ONLY)
 *
 * Security & Privacy Boundary:
 *   - Scans STRICTLY public (`private === false`, `visibility === "public"`),
 *     non-archived repositories owned by OWNER.
 *   - Uses ONLY the default GITHUB_TOKEN (never private PATs or external secrets).
 *   - NEVER reads, references, or logs any private repository, secret, or internal server.
 *   - Writes summary to GITHUB_STEP_SUMMARY and upserts a single tracking issue in this public repo.
 *   - Uses zero GitHub Actions Artifact storage.
 */
import fs from "node:fs";

const OWNER = process.env.WATCH_OWNER || "davidpovarsky";
const TARGET_REPO = process.env.GITHUB_REPOSITORY || `${OWNER}/github-automation`;
const TOKEN = process.env.GITHUB_TOKEN || "";
const ISSUE_TITLE = "Hygiene, Code Atlas & Fork Provenance Drift Dashboard (Public Repos)";
const ISSUE_LABEL = "hygiene-drift";
const MAX_ISSUE_BODY_CHARS = 62000;

const ARGS = new Set(process.argv.slice(2));
const DRY_RUN = ARGS.has("--dry-run") || process.env.DRY_RUN === "true";
const FAIL_ON_DRIFT = ARGS.has("--fail-on-drift") || process.env.FAIL_ON_DRIFT === "true";

const HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "itorah-public-hygiene-drift-watch",
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

const apiStats = {
  requests: 0,
  guardCacheHits: 0,
  guardFetches: 0,
  rateLimitRemaining: null,
  rateLimitLimit: null,
};

// Exclusion & forbidden path rules aligned with Repository Cleanliness Policy
const EXEMPT_PATH_RE = /(^|\/)(Tests|tests|Fixtures|fixtures|testdata|test-data)\//;
const FORBIDDEN_PATTERNS = [
  { label: "evidence/artifacts/reports dir", re: /(^|\/)(evidence|Evidence|Verification|artifacts|reports)\// },
  { label: "docs validation dir", re: /^docs\/(.*\/)?(validation|Validation)\// },
  { label: "Documentation validation/QA dir", re: /^Documentation\/(Validation|QA)\// },
  { label: "root *.log", re: /^[^/]+\.log$/i },
  { label: "root *.zip", re: /^[^/]+\.zip$/i },
  { label: "root duplicate * (2).* file", re: /^[^/]+ \(\d+\)\.[^/]+$/ },
];

async function gh(path, options = {}, attempt = 0) {
  const url = path.startsWith("http") ? path : `https://api.github.com/${path}`;
  apiStats.requests++;
  const res = await fetch(url, {
    ...options,
    headers: { ...HEADERS, ...(options.headers || {}) },
  });

  const rem = res.headers.get("x-ratelimit-remaining");
  const lim = res.headers.get("x-ratelimit-limit");
  if (rem !== null) apiStats.rateLimitRemaining = Number(rem);
  if (lim !== null) apiStats.rateLimitLimit = Number(lim);

  if (res.status >= 500 && attempt < 2) {
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    return gh(path, options, attempt + 1);
  }

  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { ok: res.ok, status: res.status, data };
}

async function listAllPublicRepos() {
  const repos = [];
  for (let page = 1; page <= 10; page++) {
    const res = await gh(
      `users/${OWNER}/repos?type=owner&sort=pushed&per_page=100&page=${page}`
    );
    if (!res.ok || !Array.isArray(res.data)) {
      throw new Error(
        `Failed to list public repos for ${OWNER} (page ${page}, HTTP ${res.status})`
      );
    }
    const batch = res.data;
    if (batch.length === 0) break;
    for (const r of batch) {
      // HARD PRIVACY GATE: strictly public, non-archived, non-disabled repos ONLY
      if (r.private !== false) continue;
      if (r.visibility && r.visibility !== "public") continue;
      if (r.archived === true || r.disabled === true) continue;
      // Exclude empty .github meta repository if present
      if (r.name === ".github" && r.size === 0) continue;
      repos.push(r);
    }
    if (batch.length < 100) break;
  }
  return repos;
}

/**
 * Parses a GitHub Actions workflow YAML to check whether its top-level `on:`
 * trigger section declares both `pull_request` and `push`.
 */
function checkGuardTriggers(yamlText) {
  if (typeof yamlText !== "string" || !yamlText.trim()) {
    return { hasPullRequest: false, hasPush: false };
  }

  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  let inOnBlock = false;
  const onChunks = [];

  for (const rawLine of lines) {
    // Strip YAML comments outside simple inline values
    const line = rawLine.replace(/#.*$/, "");
    if (!line.trim()) continue;

    if (!inOnBlock) {
      const m = line.match(/^(?:on|"on"|'on')\s*:(.*)$/);
      if (m) {
        inOnBlock = true;
        const inlineRest = m[1].trim();
        if (inlineRest) {
          onChunks.push(inlineRest);
          // Single-line `on: [push, pull_request]` or `on: push` ends immediately
          if (inlineRest.startsWith("[") || /^[A-Za-z0-9_'"-]+$/.test(inlineRest)) {
            break;
          }
        }
      }
      continue;
    }

    // Stop when we reach the next top-level key (no leading indentation)
    if (/^[^\s-]/.test(line)) {
      break;
    }
    onChunks.push(line.trim());
  }

  const onSection = onChunks.join("\n");
  const hasPullRequest = /(?:^|[\s,[{-])(?:pull_request|"pull_request"|'pull_request')(?=$|[\s,\]}:])/m.test(
    onSection
  );
  const hasPush = /(?:^|[\s,[{-])(?:push|"push"|'push')(?=$|[\s,\]}:])/m.test(onSection);

  return { hasPullRequest, hasPush };
}

// Content-addressed cache by Git blob SHA (with in-flight promise deduplication)
const guardShaCache = new Map();

async function verifyGuardTriggers(repoName, defaultBranch, blobSha, prefetchedContent = null) {
  if (blobSha && guardShaCache.has(blobSha)) {
    apiStats.guardCacheHits++;
    return guardShaCache.get(blobSha);
  }

  const work = (async () => {
    let text = prefetchedContent;
    if (text === null) {
      apiStats.guardFetches++;
      if (blobSha) {
        const blobRes = await gh(`repos/${OWNER}/${repoName}/git/blobs/${blobSha}`);
        if (!blobRes.ok || !blobRes.data?.content) {
          return { readable: false, hasPullRequest: false, hasPush: false };
        }
        text = Buffer.from(blobRes.data.content, "base64").toString("utf8");
      } else {
        const contentRes = await gh(
          `repos/${OWNER}/${repoName}/contents/.github/workflows/evidence-hygiene-guard.yml?ref=${encodeURIComponent(defaultBranch)}`
        );
        if (!contentRes.ok || !contentRes.data?.content) {
          return { readable: false, hasPullRequest: false, hasPush: false };
        }
        text = Buffer.from(contentRes.data.content, "base64").toString("utf8");
      }
    }
    const triggers = checkGuardTriggers(text);
    return { readable: true, ...triggers };
  })();

  if (blobSha) {
    guardShaCache.set(blobSha, work);
  }
  return work;
}

function findForbiddenPaths(blobPaths) {
  const hits = [];
  for (const p of blobPaths) {
    if (EXEMPT_PATH_RE.test(p)) continue;
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.re.test(p)) {
        hits.push({ path: p, reason: rule.label });
        break;
      }
    }
  }
  hits.sort((a, b) => a.path.localeCompare(b.path));
  return hits;
}

async function inspectRepo(repo) {
  const name = repo.name;
  const defaultBranch = repo.default_branch || "main";
  const isFork = repo.fork === true;

  const treeRes = await gh(
    `repos/${OWNER}/${name}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`
  );

  if (!treeRes.ok || !Array.isArray(treeRes.data?.tree)) {
    return {
      name,
      defaultBranch,
      isFork,
      pushedAt: (repo.pushed_at || "").slice(0, 10),
      emptyOrUnreadable: true,
      treeStatus: treeRes.status,
      clean: false,
      drifts: [
        treeRes.status === 409
          ? "empty repository (no commits on default branch)"
          : `failed to read git tree (HTTP ${treeRes.status})`,
      ],
      guard: { exists: false, hasPullRequest: false, hasPush: false, ok: false },
      hasCodeAtlas: false,
      hasModulesMd: false,
      hasEvidenceArchive: false,
      hasUpstreamFork: false,
      forbiddenCount: 0,
      forbiddenSamples: [],
      truncated: false,
    };
  }

  const truncated = Boolean(treeRes.data.truncated);
  const blobMap = new Map();
  for (const entry of treeRes.data.tree) {
    if (entry.type === "blob") {
      blobMap.set(entry.path, entry.sha);
    }
  }

  let hasCodeAtlas = blobMap.has("CODE_ATLAS.md");
  let hasModulesMd = blobMap.has(".github/code-atlas/current/MODULES.md");
  let hasEvidenceArchive = blobMap.has("EVIDENCE_ARCHIVE.md");
  let hasUpstreamFork = blobMap.has("UPSTREAM_FORK.md");
  let guardSha = blobMap.get(".github/workflows/evidence-hygiene-guard.yml") || null;
  let guardPrefetchedText = null;

  // Fallback checks when GitHub truncates very large recursive trees (>100k entries / 7MB)
  if (truncated) {
    if (!hasCodeAtlas || !hasEvidenceArchive || (isFork && !hasUpstreamFork)) {
      const rootRes = await gh(
        `repos/${OWNER}/${name}/git/trees/${encodeURIComponent(defaultBranch)}`
      );
      if (rootRes.ok && Array.isArray(rootRes.data?.tree)) {
        const rootBlobs = new Set(
          rootRes.data.tree.filter((e) => e.type === "blob").map((e) => e.path)
        );
        if (rootBlobs.has("CODE_ATLAS.md")) hasCodeAtlas = true;
        if (rootBlobs.has("EVIDENCE_ARCHIVE.md")) hasEvidenceArchive = true;
        if (rootBlobs.has("UPSTREAM_FORK.md")) hasUpstreamFork = true;
      }
    }
    if (!hasModulesMd) {
      const modRes = await gh(
        `repos/${OWNER}/${name}/contents/.github/code-atlas/current/MODULES.md?ref=${encodeURIComponent(defaultBranch)}`
      );
      if (modRes.ok) hasModulesMd = true;
    }
    if (!guardSha) {
      const gRes = await gh(
        `repos/${OWNER}/${name}/contents/.github/workflows/evidence-hygiene-guard.yml?ref=${encodeURIComponent(defaultBranch)}`
      );
      if (gRes.ok && gRes.data?.sha) {
        guardSha = gRes.data.sha;
        if (gRes.data.content) {
          guardPrefetchedText = Buffer.from(gRes.data.content, "base64").toString("utf8");
        }
      }
    }
  }

  let guard = { exists: false, hasPullRequest: false, hasPush: false, ok: false };
  if (guardSha) {
    const t = await verifyGuardTriggers(name, defaultBranch, guardSha, guardPrefetchedText);
    guard = {
      exists: true,
      readable: t.readable,
      hasPullRequest: t.hasPullRequest,
      hasPush: t.hasPush,
      ok: Boolean(t.readable && t.hasPullRequest && t.hasPush),
    };
  }

  const forbiddenHits = findForbiddenPaths(blobMap.keys());
  const drifts = [];

  if (!guard.exists) {
    drifts.push("missing `.github/workflows/evidence-hygiene-guard.yml`");
  } else if (!guard.ok) {
    const missing = [];
    if (!guard.hasPullRequest) missing.push("`pull_request`");
    if (!guard.hasPush) missing.push("`push`");
    drifts.push(
      missing.length > 0
        ? `guard missing trigger(s): ${missing.join(", ")}`
        : "guard workflow unreadable"
    );
  }

  if (!hasCodeAtlas && !hasModulesMd) {
    drifts.push("missing `CODE_ATLAS.md` & `.github/code-atlas/current/MODULES.md`");
  } else if (!hasCodeAtlas) {
    drifts.push("missing `CODE_ATLAS.md`");
  } else if (!hasModulesMd) {
    drifts.push("missing `.github/code-atlas/current/MODULES.md`");
  }

  if (!hasEvidenceArchive) {
    drifts.push("missing `EVIDENCE_ARCHIVE.md`");
  }

  if (isFork && !hasUpstreamFork) {
    drifts.push("missing `UPSTREAM_FORK.md`");
  }

  if (forbiddenHits.length > 0) {
    const samplePaths = forbiddenHits.slice(0, 3).map((h) => `\`${h.path}\``);
    const extra = forbiddenHits.length > 3 ? ` (+${forbiddenHits.length - 3} more)` : "";
    drifts.push(`${forbiddenHits.length} forbidden path(s): ${samplePaths.join(", ")}${extra}`);
  }

  return {
    name,
    defaultBranch,
    isFork,
    pushedAt: (repo.pushed_at || "").slice(0, 10),
    emptyOrUnreadable: false,
    clean: drifts.length === 0,
    drifts,
    guard,
    hasCodeAtlas,
    hasModulesMd,
    hasEvidenceArchive,
    hasUpstreamFork,
    forbiddenCount: forbiddenHits.length,
    forbiddenSamples: forbiddenHits.slice(0, 5),
    truncated,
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

function summarizeResults(results) {
  const total = results.length;
  const clean = results.filter((r) => r.clean);
  const drifted = results.filter((r) => !r.clean);
  const forks = results.filter((r) => r.isFork);

  return {
    total,
    cleanCount: clean.length,
    driftedCount: drifted.length,
    forkCount: forks.length,
    guardPass: results.filter((r) => r.guard.ok).length,
    atlasPass: results.filter((r) => r.hasCodeAtlas && r.hasModulesMd).length,
    archivePass: results.filter((r) => r.hasEvidenceArchive).length,
    forkDocPass: forks.filter((r) => r.hasUpstreamFork).length,
    zeroForbiddenPass: results.filter((r) => !r.emptyOrUnreadable && r.forbiddenCount === 0).length,
    truncatedCount: results.filter((r) => r.truncated).length,
    clean,
    drifted,
  };
}

function guardIcon(r) {
  if (r.guard.ok) return "✅";
  if (r.guard.exists) return "⚠️";
  return "❌";
}

function atlasIcon(r) {
  if (r.hasCodeAtlas && r.hasModulesMd) return "✅";
  if (r.hasCodeAtlas || r.hasModulesMd) return "⚠️";
  return "❌";
}

function buildMarkdown(results, summary) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const statusBanner =
    summary.driftedCount === 0
      ? `✅ **ALL CLEAN** — \`${summary.cleanCount}/${summary.total}\` public repositories pass all checks`
      : `⚠️ **DRIFT DETECTED** — \`${summary.cleanCount}\` clean · \`${summary.driftedCount}\` drifted out of \`${summary.total}\` public repositories`;

  const lines = [
    `# Hygiene, Code Atlas & Fork Provenance Drift Dashboard`,
    "",
    `> ${statusBanner}`,
    "",
    `- **Last scan (UTC):** \`${now}\``,
    `- **Scope:** \`${summary.total}\` public, non-archived repositories of \`${OWNER}\` (\`${summary.forkCount}\` forks · \`${summary.total - summary.forkCount}\` standalone)`,
    `- **Privacy & Cost:** Strictly public repos only · default \`GITHUB_TOKEN\` · zero private repo access · zero GitHub Actions Artifacts (\`$0\`)`,
    "",
    "## Check Coverage Summary",
    "",
    "| Check | Passing | Coverage |",
    "|---|---:|---:|",
    `| Evidence Hygiene Guard (\`.github/workflows/evidence-hygiene-guard.yml\` with \`pull_request\` + \`push\`) | \`${summary.guardPass}/${summary.total}\` | ${pct(summary.guardPass, summary.total)} |`,
    `| Live Code Atlas (\`CODE_ATLAS.md\` + \`.github/code-atlas/current/MODULES.md\`) | \`${summary.atlasPass}/${summary.total}\` | ${pct(summary.atlasPass, summary.total)} |`,
    `| Evidence Archive (\`EVIDENCE_ARCHIVE.md\`) | \`${summary.archivePass}/${summary.total}\` | ${pct(summary.archivePass, summary.total)} |`,
    `| Fork Provenance (\`UPSTREAM_FORK.md\` on forks) | \`${summary.forkDocPass}/${summary.forkCount}\` | ${pct(summary.forkDocPass, summary.forkCount)} |`,
    `| Zero Forbidden Tracked Paths | \`${summary.zeroForbiddenPass}/${summary.total}\` | ${pct(summary.zeroForbiddenPass, summary.total)} |`,
    "",
  ];

  if (summary.driftedCount === 0) {
    lines.push(
      "## Drifted Repositories (0)",
      "",
      "No hygiene, Code Atlas, or fork provenance drift detected across any public non-archived repository. 🎉",
      ""
    );
  } else {
    const sortedDrifted = [...summary.drifted].sort((a, b) => {
      const aScore = (a.guard.exists ? 1 : 0) + (a.hasCodeAtlas ? 1 : 0) + (a.hasEvidenceArchive ? 1 : 0) + (a.forbiddenCount > 0 ? 1 : 0);
      const bScore = (b.guard.exists ? 1 : 0) + (b.hasCodeAtlas ? 1 : 0) + (b.hasEvidenceArchive ? 1 : 0) + (b.forbiddenCount > 0 ? 1 : 0);
      if (bScore !== aScore) return bScore - aScore;
      return a.name.localeCompare(b.name);
    });
    lines.push(
      `## Drifted Repositories (${summary.driftedCount})`,
      "",
      "| Repository | Branch | Type | Guard | Atlas | Archive | Fork Doc | Clean Paths | Drift Details |",
      "|---|---|---|:---:|:---:|:---:|:---:|:---:|---|"
    );
    for (const r of sortedDrifted) {
      const repoLink = `[\`${r.name}\`](https://github.com/${OWNER}/${r.name})`;
      const typeStr = r.isFork ? "Fork" : "Repo";
      const forkIcon = r.isFork ? (r.hasUpstreamFork ? "✅" : "❌") : "—";
      const pathsIcon = r.emptyOrUnreadable ? "❓" : r.forbiddenCount === 0 ? "✅" : `❌ (${r.forbiddenCount})`;
      const details = r.drifts.join("; ").replace(/\|/g, "\\|");
      lines.push(
        `| ${repoLink} | \`${r.defaultBranch}\` | ${typeStr} | ${guardIcon(r)} | ${atlasIcon(r)} | ${r.hasEvidenceArchive ? "✅" : "❌"} | ${forkIcon} | ${pathsIcon} | ${details} |`
      );
    }
    lines.push("");
  }

  const sortedClean = [...summary.clean].sort((a, b) => a.name.localeCompare(b.name));
  lines.push(
    `<details>`,
    `<summary>Clean Repositories (${summary.cleanCount})</summary>`,
    "",
    "| Repository | Branch | Type | Last Push | Guard | Atlas | Archive | Fork Doc | Clean Paths |",
    "|---|---|---|---|---|---|---|---|---|"
  );
  for (const r of sortedClean) {
    const repoLink = `[\`${r.name}\`](https://github.com/${OWNER}/${r.name})`;
    const typeStr = r.isFork ? "Fork" : "Repo";
    const forkIcon = r.isFork ? "✅" : "—";
    const truncNote = r.truncated ? " *(truncated tree verified)*" : "";
    lines.push(
      `| ${repoLink}${truncNote} | \`${r.defaultBranch}\` | ${typeStr} | \`${r.pushedAt}\` | ✅ | ✅ | ✅ | ${forkIcon} | ✅ |`
    );
  }
  lines.push(
    "",
    "</details>",
    "",
    `_API efficiency: \`${apiStats.requests}\` REST requests · \`${apiStats.guardFetches}\` guard blob fetches · \`${apiStats.guardCacheHits}\` SHA cache hits${apiStats.rateLimitRemaining !== null ? ` · rate limit remaining \`${apiStats.rateLimitRemaining}/${apiStats.rateLimitLimit}\`` : ""}._`
  );

  let md = lines.join("\n") + "\n";
  if (md.length > MAX_ISSUE_BODY_CHARS) {
    md =
      md.slice(0, MAX_ISSUE_BODY_CHARS - 200) +
      "\n\n---\n_Output truncated to stay within GitHub issue body size limit. See workflow logs for full details._\n";
  }
  return md;
}

function pct(part, total) {
  if (total === 0) return "100%";
  return `${Math.round((part / total) * 100)}%`;
}

function printConsoleSummary(summary) {
  console.log("");
  console.log("=== Public Hygiene, Code Atlas & Fork Provenance Drift Watch ===");
  console.log(`Owner:         ${OWNER} (public non-archived repos ONLY)`);
  console.log(`Scanned:       ${summary.total} repos (${summary.forkCount} forks, ${summary.total - summary.forkCount} standalone)`);
  console.log(`Clean:         ${summary.cleanCount}`);
  console.log(`Drifted:       ${summary.driftedCount}`);
  console.log(
    `Checks:        Guard ${summary.guardPass}/${summary.total} | Atlas ${summary.atlasPass}/${summary.total} | Archive ${summary.archivePass}/${summary.total} | ForkDoc ${summary.forkDocPass}/${summary.forkCount} | CleanPaths ${summary.zeroForbiddenPass}/${summary.total}`
  );
  console.log(
    `API usage:     ${apiStats.requests} requests (${apiStats.guardFetches} guard fetches, ${apiStats.guardCacheHits} SHA cache hits${apiStats.rateLimitRemaining !== null ? `, remaining ${apiStats.rateLimitRemaining}/${apiStats.rateLimitLimit}` : ""})`
  );

  if (summary.driftedCount > 0) {
    console.log("");
    console.log("Drifted repositories:");
    const sorted = [...summary.drifted].sort((a, b) => a.name.localeCompare(b.name));
    for (const r of sorted) {
      console.log(`  - ${r.name} (${r.defaultBranch}${r.isFork ? ", fork" : ""}): ${r.drifts.join("; ")}`);
    }
  } else {
    console.log("");
    console.log("All scanned public repositories are clean.");
  }
  console.log("");
}

async function ensureLabel(owner, repo) {
  const existing = await gh(`repos/${owner}/${repo}/labels/${encodeURIComponent(ISSUE_LABEL)}`);
  if (existing.ok) return true;
  if (existing.status === 404) {
    const created = await gh(`repos/${owner}/${repo}/labels`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: ISSUE_LABEL,
        color: "d93f0b",
        description: "Automated daily hygiene, Code Atlas & fork provenance drift dashboard",
      }),
    });
    return created.ok;
  }
  return false;
}

async function findExistingDashboardIssue(owner, repo) {
  for (let page = 1; page <= 5; page++) {
    const res = await gh(
      `repos/${owner}/${repo}/issues?state=open&per_page=100&page=${page}`
    );
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) break;
    const match = res.data.find((i) => !i.pull_request && i.title === ISSUE_TITLE);
    if (match) return match;
    if (res.data.length < 100) break;
  }
  return null;
}

async function upsertTrackingIssue(markdown) {
  if (DRY_RUN) {
    console.log("[dry-run] Skipping GitHub tracking issue upsert.");
    return null;
  }
  if (!TOKEN || process.env.UPDATE_TRACKING_ISSUE === "false") {
    console.log("Skipping GitHub tracking issue upsert (no GITHUB_TOKEN or disabled).");
    return null;
  }

  const [owner, repo] = TARGET_REPO.split("/");
  const labelReady = await ensureLabel(owner, repo);
  const existing = await findExistingDashboardIssue(owner, repo);

  if (existing) {
    const existingLabels = (existing.labels || []).map((l) =>
      typeof l === "string" ? l : l.name
    );
    const nextLabels = labelReady
      ? Array.from(new Set([...existingLabels, ISSUE_LABEL]))
      : existingLabels;

    const updated = await gh(`repos/${owner}/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: markdown, labels: nextLabels }),
    });
    if (!updated.ok) {
      throw new Error(
        `Failed to update tracking issue #${existing.number} (HTTP ${updated.status})`
      );
    }
    console.log(`Updated tracking issue #${existing.number}: ${updated.data?.html_url || ""}`);
    return updated.data;
  }

  const payload = {
    title: ISSUE_TITLE,
    body: markdown,
    ...(labelReady ? { labels: [ISSUE_LABEL] } : {}),
  };
  const created = await gh(`repos/${owner}/${repo}/issues`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!created.ok) {
    throw new Error(`Failed to create tracking issue (HTTP ${created.status})`);
  }
  console.log(`Created tracking issue #${created.data?.number}: ${created.data?.html_url || ""}`);
  return created.data;
}

async function main() {
  const repos = await listAllPublicRepos();
  console.log(`Discovered ${repos.length} public non-archived repositories for ${OWNER}`);
  const results = await mapPool(repos, 8, inspectRepo);
  const summary = summarizeResults(results);
  const markdown = buildMarkdown(results, summary);

  printConsoleSummary(summary);

  if (!DRY_RUN && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, "utf8");
  }

  await upsertTrackingIssue(markdown);

  if (FAIL_ON_DRIFT && summary.driftedCount > 0) {
    console.error(
      `Exiting with code 1 because fail_on_drift=true and ${summary.driftedCount} repo(s) have drift.`
    );
    process.exit(1);
  }
  console.log("Public hygiene drift watch completed cleanly.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
