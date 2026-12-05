# Agent Reach source metadata

- Upstream project: `Panniantong/Agent-Reach`
- Upstream repository: `https://github.com/Panniantong/Agent-Reach`
- Upstream tag: `v1.5.0`
- Upstream commit: `f65526cbaaad3879473acc1ba6dbefd195caf2be`
- Upstream license: `MIT`
- Imported on: `2026-08-11`
- Hermes package version: `1.5.0-hawala.1`
- Active Hermes skill: `SKILL.md`
- Archived upstream skill: `references/upstream-SKILL.md` (not discoverable as
  an active `SKILL.md`)

The six upstream reference categories and the archived upstream skill are
byte-for-byte copies from the commit above. `SKILL.md` is the only active skill
and carries the authoritative Hermes connector, browser, fallback, credential,
and lifecycle overrides.

## Vendored file integrity (SHA-256)

| File | SHA-256 |
|---|---|
| `LICENSE` | `e94c131ac1c2f78cfd8f7e69da354c0ff58e4e54071697703d56856c036de402` |
| `references/upstream-SKILL.md` | `a9a3ffa3efe24f0d2f52595de2fb1d9d0bea3e36a6caea58eb4e7f752186c8d2` |
| `references/career.md` | `e70badf6c860a55cc049c15cc5cef31ca0fa2a2ae9ae1f72ade24b91844c1a2f` |
| `references/dev.md` | `f6f91107557eacf1d28a023d597eb5a61353a8a6ede286c3c0a4888d274df9fe` |
| `references/search.md` | `8eabfb645505148ea32e22e372c6d5a48615fba2e2f00eb8590e07464833851b` |
| `references/social.md` | `4226d43a3c1b3d6c9ab312e86d08b93da4493cc6232ffacc308596582a0abc48` |
| `references/video.md` | `f4b58c88f877b53e259fecbedc5ac5e111dd3403afebd1f86c45027af3fe099f` |
| `references/web.md` | `2495c2e290508b5b98337db679d5b2ff30314aa5b20243c7ff44486a72c3eff2` |

The active Hermes override is intentionally not assigned the upstream skill
hash because it is a maintained adaptation. When upgrading, import a new
upstream version as a new reviewed package revision, update this inventory,
and run the contract tests. Runtime agents must not self-update it.
