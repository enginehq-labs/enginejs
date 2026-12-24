# Releasing EngineJS

This file gives the release procedure for the four published packages:
`@enginehq/core`, `@enginehq/auth`, `@enginehq/express` and `enginehq`.

All four packages use one version. Each package pins the other EngineJS packages to
that exact version. Run every command from the repository root with Node.js 22 or later.

## One-time setup

The `Release` workflow (`.github/workflows/release.yml`) stages the packages on npm
with npm trusted publishing. Trusted publishing uses an OIDC token from GitHub
Actions, so the workflow needs no npm token and no one-time password (OTP).

The workflow uses staged publishing. A staged version is not public. A maintainer
must approve each staged version on npm with 2FA. Thus a bad merge or a changed
workflow cannot make a version public without the approval.

Do these steps one time for each of the four packages:

1. Sign in to npmjs.com with an account that can publish the package.
2. Open the package page, then open **Settings**.
3. In **Trusted Publisher**, select **GitHub Actions**.
4. Enter these values:

   | Field | Value |
   |---|---|
   | Organization or user | `enginehq-labs` |
   | Repository | `enginejs` |
   | Workflow filename | `release.yml` |
   | Environment name | (empty) |

5. In **Allowed actions**, keep **Allow npm publish** and **Allow npm dist-tag**
   clear. npm always allows `npm stage publish`. The workflow uses only
   `npm stage publish`.
6. Save the trusted publisher.

npm does not examine these values when you save them. An incorrect value causes an
error only at publish time.

You can also add the trusted publisher with the npm CLI (npm 11.15.0 or later). The
command needs 2FA:

```bash
for pkg in @enginehq/core @enginehq/auth @enginehq/express enginehq; do
  npm trust github "$pkg" --file release.yml --repo enginehq-labs/enginejs --allow-stage-publish
done
```

After the first approved release from the workflow, you can disallow token publishing. Open
**Settings** > **Publishing access** for each package and select
**Require two-factor authentication and disallow tokens**. Trusted publishing
continues to work.

### 1. Prepare the changelog

1. Open `CHANGELOG.md`.
2. Change the `Unreleased` heading to `X.Y.Z - YYYY-MM-DD`.
3. Add a new empty `Unreleased` section above it.

Put each breaking change in the "Breaking changes" list of the release.

### 2. Change the versions

Set the new version in the root `package.json` and in the four workspace `package.json`
files. The command also sets the internal EngineJS dependencies to the new version.

```bash
VERSION=X.Y.Z node -e '
const fs = require("node:fs");
const v = process.env.VERSION;
const names = ["@enginehq/core", "@enginehq/auth", "@enginehq/express", "enginehq"];
for (const f of ["package.json", "core/package.json", "auth/package.json", "express/package.json", "enginehq/package.json"]) {
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.version = v;
  for (const n of names) if (p.dependencies?.[n]) p.dependencies[n] = v;
  fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
}'
npm install
```

`npm install` writes the new versions to `package-lock.json`.

Do not use `npm version --workspaces` for this step. It does not change the internal
dependencies, so the packages keep the old pins.

Examine the result. Replace `<old version>` with the previous version. The command
must give no output:

```bash
git grep -n '"<old version>"' -- package.json '*/package.json'
```

### 3. Build, test and examine the tarballs

```bash
npm ci
npm run build
npm run typecheck
ENGINEJS_DOCKER_PULL=1 npm run release:check
```

`npm run release:check` runs the unit tests and the integration tests. Then it runs
`npm pack --dry-run` for each package. The integration tests need Docker.

Read the test output. A test that reports `# SKIP` is a failure. If Docker does not run,
the integration tests skip and the command still exits 0.

Read the `npm pack --dry-run` output. Each tarball must contain `dist/`, `README.md` and `LICENSE`.
The `enginehq` tarball must also contain `bin/`.

### 4. Merge the release

1. Commit the changes on a branch with the message `chore: release vX.Y.Z`.
2. Open a pull request to `main`.
3. Wait until CI passes, then merge the pull request.

The merge starts the release. You do not push a tag.

### 5. Let the `Release` workflow run

The `Release` workflow runs on each push to `main`. It reads the version from the
root `package.json`. If the GitHub release `vX.Y.Z` exists (draft or public), the
workflow stops and does nothing. Thus a commit that does not change the version
does not start a release.

For a new version, the workflow does these steps:

1. It makes sure that each package has version `X.Y.Z` and pins the other EngineJS
   packages to `X.Y.Z`.
2. It makes sure that `CHANGELOG.md` has a `X.Y.Z - YYYY-MM-DD` section.
3. It runs `npm ci`, the build, the typecheck and `npm run release:check`. A
   skipped test stops the release.
4. It creates the annotated tag `vX.Y.Z` on the merge commit and pushes it.
5. It stages `@enginehq/core`, `@enginehq/auth`, `@enginehq/express` and
   `enginehq` on npm in that order, with provenance. It skips a version that is
   already public on npm.
6. It creates a draft GitHub release `vX.Y.Z`. The notes are the `X.Y.Z` section
   of `CHANGELOG.md`.

The run summary lists the staged versions. You can also start the workflow on
`main` from the **Actions** tab (**Run workflow**).

### 6. Approve the staged versions on npm

Make sure that the `Release` workflow run on the merge commit passed. Then approve
the four staged versions. The versions are not public until you approve them.

On npmjs.com:

1. Open your account settings, then open the **Staged Packages** tab.
2. Find the `X.Y.Z` versions of `@enginehq/core`, `@enginehq/auth`,
   `@enginehq/express` and `enginehq`.
3. Approve each version. Use this order: `@enginehq/core`, `@enginehq/auth`,
   `@enginehq/express`, `enginehq`. npm asks for 2FA.

If your account has batch actions, select **Add to batch** for each of the four
versions. Then select **Approve (4)** and complete one 2FA challenge.

You can also approve with the npm CLI (npm 11.15.0 or later). Each approval asks
for 2FA:

```bash
npm stage list
npm stage approve <stage-id>
```

To stop a release, reject the staged versions on the same tab, or run
`npm stage reject <stage-id>`.

### 7. Let the `Publish release` workflow publish the GitHub release

The `Publish release` workflow (`.github/workflows/publish-release.yml`) runs every
30 minutes. It finds each draft release with a `vX.Y.Z` tag. When all four packages
of that version are public on npm, it publishes the draft and sets it as the latest
release. Thus the release becomes public at most 30 minutes after your approval.

To publish the release immediately, start the workflow from the **Actions** tab
(**Run workflow**).

If the workflow does not run, publish the draft release manually:

```bash
gh release edit vX.Y.Z --draft=false --latest
```

GitHub disables a scheduled workflow after 60 days without activity in a public
repository. If GitHub disabled the `Publish release` workflow, enable it again on
the **Actions** tab.

### 8. Examine the result

1. Make sure that npm shows the new version for each package:

   ```bash
   for pkg in @enginehq/core @enginehq/auth @enginehq/express enginehq; do npm view "$pkg" version; done
   ```

2. Make sure that the GitHub release `vX.Y.Z` is public and has the changelog notes.

### If the workflow fails

1. Read the log of the failed step and fix the cause.
2. Reject on npm each version that the failed run staged.
3. Re-run the failed workflow run from the **Actions** tab.

A re-run uses the same commit. It keeps a tag that the failed run created. It skips
the packages that are already public on npm.

If the fix needs a new commit, the tag `vX.Y.Z` can be on the old commit. Then the
workflow stops with an error. Delete the tag on GitHub, then run the workflow on
`main` again:

```bash
git push origin --delete vX.Y.Z
```

## Manual publish (fallback)

Use this procedure only if the `Release` workflow cannot publish. The npm account
uses 2FA for writes. Each publish needs a new OTP.

```bash
npm ci
npm run build
npm publish -w @enginehq/core --otp=<OTP>
npm publish -w @enginehq/auth --otp=<OTP>
npm publish -w @enginehq/express --otp=<OTP>
npm publish -w enginehq --otp=<OTP>
```

Then run the `Release` workflow on `main` from the **Actions** tab. The workflow
creates the tag, skips the packages that are already on npm and creates the draft
GitHub release. Step 7 then publishes the release.

## CI

`.github/workflows/ci.yml` runs build, typecheck, unit tests and integration tests on
each push to `main` and on each pull request.

The integration suite starts its own Postgres containers through the Docker CLI.
CI sets `ENGINEJS_DOCKER_PULL=1`, so the harness can pull the image. CI fails the build
if an integration test reports `# SKIP`. A skipped test exits 0, so an environment
without Docker gives a green result that tests nothing.

`.github/workflows/release.yml` runs on each push to `main`. Step 5 of the release
checklist describes it. Do not rename the file. The npm trusted publisher
configuration names it.

`.github/workflows/publish-release.yml` runs every 30 minutes and on a manual run.
Step 7 of the release checklist describes it.
