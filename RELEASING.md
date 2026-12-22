# Releasing EngineJS

This file gives the release procedure for the four published packages:
`@enginehq/core`, `@enginehq/auth`, `@enginehq/express` and `enginehq`.

All four packages use one version. Each package pins the other EngineJS packages to
that exact version. Run every command from the repository root with Node.js 22 or later.

## One-time setup

1. Make sure that you have access to npm and GitHub:
   - `npm whoami`
   - `gh auth status`
2. Make sure that you have access to the npm organization:
   - `npm org ls enginehq`

## Release checklist (vX.Y.Z)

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

### 4. Commit the release

```bash
git add CHANGELOG.md package.json package-lock.json */package.json
git commit -m "chore: release vX.Y.Z"
git push origin main
```

Wait until CI passes on `main`.

### 5. Publish to npm (dependency order)

```bash
npm publish -w @enginehq/core --otp=<OTP>
npm publish -w @enginehq/auth --otp=<OTP>
npm publish -w @enginehq/express --otp=<OTP>
npm publish -w enginehq --otp=<OTP>
```

The npm account uses 2FA for writes. Each publish needs a new one-time password (OTP).

For a new package name, make sure that the name is available before you publish.
For example, `npm view <name>` must give a 404 error.

### 6. Tag and push

```bash
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

### 7. Create the GitHub release

Write the `X.Y.Z` section of `CHANGELOG.md` to a file, then create the release with
that file as the notes:

```bash
awk '/^## X\.Y\.Z /{f=1; next} /^## /{f=0} f' CHANGELOG.md > /tmp/release-notes.md
gh release create vX.Y.Z --title "vX.Y.Z" --notes-file /tmp/release-notes.md
```

Read `/tmp/release-notes.md` before you create the release. It must not be empty.

## CI

`.github/workflows/ci.yml` runs build, typecheck, unit tests and integration tests on
each push to `main` and on each pull request.

The integration suite starts its own Postgres containers through the Docker CLI.
CI sets `ENGINEJS_DOCKER_PULL=1`, so the harness can pull the image. CI fails the build
if an integration test reports `# SKIP`. A skipped test exits 0, so an environment
without Docker gives a green result that tests nothing.

## Publishing automation (future)

To publish without an OTP prompt:

- Create an npm **automation** token.
- Configure package-level MFA to allow automation publishing. Do this for each
  package after the first publish.
