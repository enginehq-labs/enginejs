# Releasing EngineJS

This file gives the release procedure for the four published packages:
`@enginehq/core`, `@enginehq/auth`, `@enginehq/express` and `enginehq`.

All four packages use one version. Each package pins the other EngineJS packages to
that exact version. Run every command from the repository root with Node.js 22 or later.

## One-time setup

The `Release` workflow (`.github/workflows/release.yml`) publishes to npm with npm
trusted publishing. Trusted publishing uses an OIDC token from GitHub Actions, so
the workflow needs no npm token and no one-time password (OTP).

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

5. In **Allowed actions**, select **Allow npm publish**. Do not select
   **Allow npm dist-tag**. The workflow uses only `npm publish`.
6. Save the trusted publisher.

npm does not examine these values when you save them. An incorrect value causes an
error only at publish time.

You can also add the trusted publisher with the npm CLI (npm 11.15.0 or later). The
command needs 2FA:

```bash
for pkg in @enginehq/core @enginehq/auth @enginehq/express enginehq; do
  npm trust github "$pkg" --file release.yml --repo enginehq-labs/enginejs --allow-publish
done
```

After the first publish from the workflow, you can disallow token publishing. Open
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
4. Wait until CI passes on `main`.

### 5. Push the tag

Push the tag on the merge commit on `main`. The tag starts the `Release` workflow.

```bash
git checkout main
git pull
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

The `Release` workflow does these steps:

1. It makes sure that the tagged commit is on `main`.
2. It makes sure that each package has version `X.Y.Z` and pins the other EngineJS
   packages to `X.Y.Z`.
3. It makes sure that `CHANGELOG.md` has a `X.Y.Z - YYYY-MM-DD` section.
4. It runs `npm ci`, the build, the typecheck and `npm run release:check`. A
   skipped test stops the release.
5. It publishes `@enginehq/core`, `@enginehq/auth`, `@enginehq/express` and
   `enginehq` in that order, with provenance. It skips a version that is already
   on npm.
6. It creates the GitHub release `vX.Y.Z`. The notes are the `X.Y.Z` section of
   `CHANGELOG.md`.

### 6. Examine the result

1. Make sure that the `Release` workflow run passed.
2. Make sure that npm shows the new version for each package:

   ```bash
   for pkg in @enginehq/core @enginehq/auth @enginehq/express enginehq; do npm view "$pkg" version; done
   ```

3. Make sure that the GitHub release `vX.Y.Z` exists and has the changelog notes.

If a step of the workflow fails, find the cause and fix it. Then re-run the failed
workflow run. The publish step skips the packages that are already on npm.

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

Then push the tag as step 5 shows. The workflow skips the packages that are already
on npm and creates the GitHub release.

## CI

`.github/workflows/ci.yml` runs build, typecheck, unit tests and integration tests on
each push to `main` and on each pull request.

The integration suite starts its own Postgres containers through the Docker CLI.
CI sets `ENGINEJS_DOCKER_PULL=1`, so the harness can pull the image. CI fails the build
if an integration test reports `# SKIP`. A skipped test exits 0, so an environment
without Docker gives a green result that tests nothing.

`.github/workflows/release.yml` runs on each push of a `v*` tag. Step 5 of the
release checklist describes it.
