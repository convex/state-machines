# Contributing

## Releases

To release, open a PR that bumps `version` in `package.json` (and
`package-lock.json`, with `npm install`) and adds a `## <version>` section at the
top of `CHANGELOG.md` saying what changed for users. Docs-only and
development-tooling changes don't need a release.

The examples are npm workspaces that install the library from the root, which
Changesets can't version, so the bump is done by hand.

When that PR merges, CI tags the commit that set the new version as
`v<version>` and starts the [Release workflow](./.github/workflows/release.yml)
on that tag. To release a different commit, tag it yourself:

```sh
gh api repos/convex/state-machines/git/refs -f ref=refs/tags/v1.2.3 -f sha=<commit>
```

Or, from a local clone: `git tag v1.2.3 <commit> && git push origin v1.2.3`.

The tag must match `package.json`'s version. Stable releases must be on `main`;
the commit may be older than the current tip. GitHub runs the release workflow
from the tagged commit, so the commit must include it. The workflow builds and
runs `npm run check` on that commit, then stages the tested package on npm.

Review the package on npm's **Staged Packages** page and approve with 2FA, or
run:

```sh
npm stage approve <stage-id>
```

Use the stage ID from the workflow log. Approve versions in order to avoid
moving `latest` backward.

### Prereleases

For a branch prerelease, set a prerelease version on that branch, such as
`1.2.3-alpha.0`, and tag its commit `v1.2.3-alpha.0`. The first prerelease
identifier selects the npm channel, such as `alpha`.

### Recovery

The tag records intent to release; npm is the source of truth for what was
staged. If the workflow fails, check npm's staged packages first:

- Tagged, but Release didn't start: start it on the tag with
  `gh workflow run release.yml -R convex/state-machines --ref v1.2.3`.
- Not staged: rerun the failed jobs
  (`gh run rerun <run-id> -R convex/state-machines --failed`), for example after
  pushing `main` if the tag went first. A rerun uses the run's original commit
  and works for 30 days.

  To release a different commit, fix the source and move the tag:

  ```sh
  gh api -X PATCH repos/convex/state-machines/git/refs/tags/v1.2.3 -f sha=<commit> -F force=true
  ```

- Staged, but rejected in review: `npm stage reject <stage-id>` frees the
  version, so you can move the tag to a corrected commit. A published version
  cannot be reused; prepare a new version instead.
