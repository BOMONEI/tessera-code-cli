# Releasing tessera-code

The exact procedure every release follows, in order. Two repositories are involved:

| Repo | Role |
|---|---|
| `BOMONEI/tessera-code` (origin, private) | Development. All history, all commits, CI (tests + release). |
| `BOMONEI/tessera-code-cli` (public) | A *snapshot* of each release tree, chained into one commit line. Users install from its Releases. |

Never merge the two: the public repo must not contain private history. The snapshot is built with
`git commit-tree`, which creates a commit that shares the tree but not the ancestry.

## 1. Before anything: verify

```sh
npm run typecheck && npx vitest run && npm run build
```

All three must pass. Failures are fixed before any commit, not after.

## 2. Version bump + changelog

- `package.json` **and** `package-lock.json` (both `version` fields — top-level and `packages.""`) → the new
  `X.Y.Z`.
- `CHANGELOG.md`: the new `## X.Y.Z — YYYY-MM-DD` section goes directly after the `# Changelog` heading.
  Style: `### Fixed` / `### Changed` / `### Added` bullets, bold lead sentence, past tense, concrete ("what
  used to happen → what happens now"), no marketing. Mention user-visible config keys if any.

## 3. Commits (private repo)

Two separate commits, in this order:

1. **Feature/fix commit** — the code + tests only (`feat:`/`fix:`/`refactor:` with a scope).
2. **Release commit** — exactly three files: `package.json`, `package-lock.json`, `CHANGELOG.md`.

```sh
git add <code files> && git commit -m "…
fix(scope): one-line subject

Body: what and why, wrapped at ~72 columns.

Co-Authored-By: qwen4-35b-a3b <qwen4-35b-a3b@bomonei>"
git add package.json package-lock.json CHANGELOG.md && git commit -m "release: X.Y.Z"
```

Conventions:
- `type(scope): subject` — `fix`, `feat`, `refactor`, `chore`, `release`. Scope is the area (`tui`, `mcp`,
  `local`, `perf`, `remote`…).
- Body in English, imperative-past mixed is fine, explains *why* and lists the user-visible behavior change.
- Always end with `Co-Authored-By: qwen4-35b-a3b <qwen4-35b-a3b@bomonei>` (release commits do not need it).

## 4. Push (private) + tag

```sh
git tag vX.Y.Z && git push origin main vX.Y.Z
```

Actions (tests + release workflows) must both end `completed success`. Poll:

```sh
TOKEN=$(security find-internet-password -s github.com -g 2>&1 | grep 'password:' | sed 's/.*"\(.*\)"/\1/')
curl -s -H "Authorization: token $TOKEN" \
  "https://api.github.com/repos/BOMONEI/tessera-code/actions/runs?per_page=4" \
  | python3 -c "import json,sys; [print(r['head_sha'][:8], r['name'], r['status'], r['conclusion']) for r in json.load(sys.stdin)['workflow_runs']]"
```

Note: the runs' `head_sha` is the tip commit that was pushed (the release commit), not the feature commit —
filter on that. Transient CI failures (observed once on a Windows runner) get one re-run before investigating.

## 5. The public snapshot

Each release becomes one commit whose parent is the previous release's snapshot commit. The chain is
append-only — this is what keeps the public repo's diff between releases exactly one release's worth of files.

```sh
# PARENT = the previous snapshot's sha (the chain's tail; see the table below)
SNAP=$(git commit-tree 'main^{tree}' -p <PARENT> -m "release: X.Y.Z

Co-Authored-By: qwen4-35b-a3b <qwen4-35b-a3b@bomonei>")

TOKEN=$(security find-internet-password -s github.com -g 2>&1 | grep 'password:' | sed 's/.*"\(.*\)"/\1/')
git push https://x-access-token:$TOKEN@github.com/BOMONEI/tessera-code-cli.git $SNAP:refs/heads/main
git tag -f vX.Y.Z $SNAP
git push -f https://x-access-token:$TOKEN@github.com/BOMONEI/tessera-code-cli.git vX.Y.Z
```

Then poll the public repo's Actions the same way (`BOMONEI/tessera-code-cli`, sha = the new `$SNAP`).

**The snapshot chain** (parent for the *next* release is the last line):

| Version | Snapshot sha |
|---|---|
| 0.8.6 | d55cd07 |
| 0.8.7 | 704ec59 |
| 0.8.7 CI fix | 0e09a74 |
| 0.8.8 | f6d7943 |
| 0.8.9 | 78aff69 |
| 0.8.10 | 6919d5a |
| 0.8.11 | 8298ab2 |
| 0.8.12 | 0cf2c69 |
| 0.8.13 | d6c5df4 |
| 0.8.14 | 32af2ee |
| 0.8.15 | f3000b9 |
| 0.8.16 | d6a1492 |
| 0.8.17 | 81cf2c1 |
| 0.8.18 | 8850b7a |
| 0.8.19 | 90aa1c7 |
| 0.8.20 | e72cacf |
| 0.8.21 | 633a344898a0173e840d189f98c5e4a648168083 |
| 0.8.23 | 3e3f7e7b4e2fbbf6e2494d4fcc75447be19cc62f |
| 0.8.24 | 4c1b6567a49f5e3cef8a24a067b3800572c22890 |
| 0.8.26 | 47f35f4c6c94c0b0a4f71b370fea167932803225 |
| 0.8.27 | dc283adcd4b6ee317533e6124adcbf3d09999e55 |
| 0.8.28 | 82375e203c17ebce3f2d49bcfc44fd8e01f4414d |
| 0.8.29 | 86721c0c3bc4aea8f465cc13654059e85cafb6e6 |
| 0.8.30 | 77c008a51e1fc70937c6d0801b2e9af6710cee61 |
| 0.8.31 | fe61cca7f69f959ce0d1ce52611aeb6344dc1751 |
| 0.8.32 | 61f189e03fe03abea18dba14399553a11fe6d35d |
| 0.8.33 | 7e75f3704a7891d9308361555533d053349f2ccd |
| 0.8.34 | a58c9ebad6b22b7ea581682d938e4d232b3c7228 |
| 0.8.35 | a738c14e13145366ca5b691bc1395aa3fc7a284c |
| 0.8.36 | 912ab9181ea244cd19a4bf68773db8e596dc118b |
| 0.8.37 | b39fc2aea33d8ddd963c46e010ca57594350507f |
| 0.8.38 | 895cfd1b502e2935d29b5e25200d34f1305b8f00 |
| 0.8.39 | 2ed5cd90f675468482149e544edde3d069defb5e |
| 0.8.40 | 123a00290edbf6024353dd5f286322f99a7b69da |
| 0.8.41 | 32c6d671756a7357159da14cc6938043f50a6090 |
| 0.8.42 | 2fbe7ef3aeff9c67a7415201c5e6d64c4948e709 |
| 0.8.43 | 22019e9deb812b38fa1bca04c250a42243328959 |
| 0.8.44 | 15d8f3f3ed3fd5fa1173bdf0477224d69ef2bf4f |
| 0.8.45 | 4cc10ccd96dadc3bccc81de41956f939f583d636 |
| 0.8.46 | a8cc7956cf4e8f521dc93b8b96e0c1433459b432 (current tail) |

⚠ The local tag `vX.Y.Z` is re-pointed onto the snapshot commit in this step (it now lives on both repos at
different commits). The private repo's tag still points at the private release commit — that is fine.

## 6. Assets + self-install

```sh
# after the public Actions finish, give the CDN ~2–3 minutes, then:
for u in https://github.com/BOMONEI/tessera-code-cli/releases/download/vX.Y.Z/tessera-code-X.Y.Z.tgz \
         https://github.com/BOMONEI/tessera-code-cli/releases/download/vX.Y.Z/install.sh; do
  curl -s -o /dev/null -w "%{http_code}\n" -L $u   # both must print 200
done

tessera update && tessera -v        # self-installs, prints the new version
git status --short                  # working tree must be clean
```

A 404 on an asset is CDN lag: wait 2–3 minutes and retry, do not re-release.

## Rules of thumb

- **No commit, push or release without the user asking.** Preparing (staging, splitting commits) is fine;
  the final push is the user's call.
- **One release per set of changes.** Feature commit and release commit are never merged into one.
- **Never rewrite the snapshot chain** — a wrong parent means a broken diff for that release. If a snapshot is
  wrong, fix forward with a new commit, not by force-pushing history.
- The GitHub token comes from the local keychain (`security find-internet-password -s github.com -g`), never
  from a file or a script argument.
