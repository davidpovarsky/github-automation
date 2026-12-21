# github-automation · מפת קוד וקטלוג מאגר

<!-- code-atlas-live-sync-20261221 -->
## קטלוג חי לענף הנוכחי (`source-integrity/automation-f798ad97`)

- **מאגר:** `davidpovarsky/github-automation` · **ענף:** `source-integrity/automation-f798ad97` · **בסיס מסונכרן:** `e4c991324f78` · **תאריך סנכרון:** `2026-12-21`
- **סה״כ נתיבים במעקב (אחרי ניקיון):** `44` · **תיקיות קוד:** `5`
- **קבצי הקטלוג החי:** [תיקיות מימוש](.github/code-atlas/current/MODULES.md) · [עץ מלא](.github/code-atlas/current/TREE.txt) · [מפתח נתיבים](.github/code-atlas/current/paths.tsv) · [הצהרות קוד](.github/code-atlas/current/symbols.tsv)
- **כללי נקיות וראיות:** [`EVIDENCE_ARCHIVE.md`](EVIDENCE_ARCHIVE.md) · [`.github/workflows/evidence-hygiene-guard.yml`](.github/workflows/evidence-hygiene-guard.yml)

### עץ ברמה העליונה (source-integrity/automation-f798ad97)

```text
  .github/  (11)
  .gitignore
  AGENTS.md
  CLAUDE.md
  EVIDENCE_ARCHIVE.md
  README.md
  action.yml
  config.json
  examples/  (1)
  index.js
  live-refresh/  (2)
  migration/  (5)
  package-lock.json
  package.json
  scripts/  (7)
  templates/  (2)
  test/  (3)
  worker/  (2)
  wrangler.toml
```

### התפלגות נתיבים (source-integrity/automation-f798ad97)

| סוג משוער | כמות | דוגמאות |
|---|---:|---|
| בנייה וכלים | 19 | `.github/workflows/account-monitor.yml` · `.github/workflows/deploy-live-activity-worker.yml` |
| מימוש | 9 | `index.js` · `live-refresh/index.js` |
| תיעוד | 7 | `AGENTS.md` · `CLAUDE.md` |
| משאבים ונכסים | 5 | `.gitignore` · `config.json` |
| בדיקות | 3 | `test/direct-notify.test.js` · `test/migration.test.js` |
| שירותים וליבה | 1 | `scripts/update-all-bridges.js` |
<!-- /code-atlas-live-sync-20261221 -->

## לפני כתיבה ובדיקות

1. בדקו את הענף ואת השינויים המקומיים (`git status --short --branch` ו־`git rev-parse HEAD`).
2. קראו את `AGENTS.md` / `CLAUDE.md` ואת `EVIDENCE_ARCHIVE.md` לפני הוספת קבצים.
3. שמרו על הפרדת Upstream/Downstream; אל תשמרו ראיות, לוגים או `.xcresult` בתוך המאגר (שמרו תחת `/mnt/development/projects/agent-evidence/github-automation/` או `.reports/`).
4. ודאו שכל קובץ קוד חדש רשום ב־`Package.swift` / `.xcodeproj` / מניפסט הבנייה המתאים.
