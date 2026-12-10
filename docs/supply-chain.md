# Supply chain

How dependency code gets into this repo, and what stops the wrong version
arriving. Tracking issue: **#531**.

## The rule

**Everything installs from the lockfile.** `pnpm install --frozen-lockfile`
installs `pnpm-lock.yaml` exactly and fails when `package.json` disagrees
with it. A bare `pnpm install` reconciles instead — it may resolve a range
afresh against the registry, and it may rewrite the lockfile.

The flag is written explicitly everywhere it appears, never left to pnpm's
default. pnpm turns `--frozen-lockfile` on by itself only when the `CI`
environment variable is set — relying on that default would give one
command two behaviours: frozen on a runner, reconciling on a contributor's
laptop, with nothing in the command line to tell them apart.

### The door npm did not have

**pnpm installs as a side effect of running something.** `npm run` and `npx`
installed nothing, ever. `pnpm run` and `pnpm exec` first reconcile
`node_modules` against `package.json` whenever the two disagree, and that
reconcile is a plain install — not `--frozen-lockfile` unless `CI` is set. So
a contributor who pulls a branch that bumps a dependency and types `pnpm run
dev`, `pnpm test` or `pnpm exec prisma migrate dev --name x` resolves against
the registry and **rewrites the committed `pnpm-lock.yaml`**, silently, with
`RAN`-style success output and exit 0 — past `minimumReleaseAge`, past the
explicit flag above, and into their next commit. It is exactly the hazard the
explicit `--frozen-lockfile` exists to prevent, arriving through a door no
`npm` command had.

`verifyDepsBeforeRun: error` in `pnpm-workspace.yaml` closes it: pnpm compares
the two, refuses to run, and installs nothing. Reproduce both halves against a
clean tree — `git archive HEAD | tar -x -C "$T"`, then `pnpm install
--frozen-lockfile` in `$T` — and drop a devDependency:

```bash
node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));
  delete p.devDependencies["pino-pretty"];
  fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")'
grep -c pino-pretty pnpm-lock.yaml     # 3 before either run
pnpm exec node -e 'console.log("RAN")'; echo "exit=$?"
grep -c pino-pretty pnpm-lock.yaml
```

Measured 2026-09-10 under pnpm 12.3.4. **Without the setting**: pnpm
reconciles, reruns `postinstall` (`prisma generate`), prints `RAN`, **exit
0** — and the count goes `3 → 0`, the lockfile rewritten. **With
`verifyDepsBeforeRun: error`**: nothing runs and nothing installs, the count
stays `3`, and the output is

```
Error: ERR_PNPM_VERIFY_DEPS_BEFORE_RUN

  × a modified manifest is no longer satisfied by the lockfile
  help: Run "pnpm install"
```

**exit 1**. The other spelling of the same refusal — `× Cannot check whether
dependencies are outdated` — is what a checkout with no `node_modules` at all
answers, so the setting also turns "forgot to install" into a named error
instead of a missing-binary one.

The cost is that every `pnpm run`/`pnpm exec` now demands a `node_modules`
consistent with `package.json`. **CI does not pay it**: every job installs
before its first `pnpm run`/`pnpm exec` — *Where this repo installs* below
derives that ordering with a command — the bootstrap steps ahead of the
install run only `pnpm --version` and `pnpm store path`, neither of which is
`run` or `exec`, and `Dockerfile`'s `build` and `migrate` stages are
`FROM deps`, which installed. That those two are ungated is measured, not
assumed: against a checkout with no `node_modules` at all
(`git archive HEAD | tar -x -C "$T"`), both answer exit 0 while
`pnpm exec node -e 'console.log(1)'` in the same tree exits 1 with
`ERR_PNPM_VERIFY_DEPS_BEFORE_RUN`.

**A FRESH WORKTREE DOES PAY IT**, and that is the case worth knowing. It has
no `node_modules`, so `pnpm run worktree:setup` — the script whose whole job
is to create one — refuses to start:

```
Error: ERR_PNPM_VERIFY_DEPS_BEFORE_RUN

  × Cannot check whether dependencies are outdated
  help: Run "pnpm install"
```

exit 1. Under npm the same sequence worked by accident: `npm run` prepends
every **ancestor** `node_modules/.bin` to PATH, and a worktree living inside
the main checkout inherited the parent's binaries. pnpm's deps check fires
first, before anything is on PATH to inherit. So `pnpm install
--frozen-lockfile` is written as the explicit first step everywhere this repo
records the sequence — `.claude/skills/verify/SKILL.md`,
`.claude/skills/solve-issue/SKILL.md`, `docs/test-database.md` §5, and
`AGENTS.md`'s mutation-probe recipe, which already had that shape. The
install inside `scripts/worktree-setup.ts` stays: a second run is a 45ms
no-op, and it is the only call site `src/lib/script-install-census.test.ts`
enforces.

The other tree that pays it is one someone shares `node_modules` into rather
than installing — see `docs/mutation-testing.md` §3, where that recipe no
longer holds.

## Where this repo installs

This census lives here rather than in a comment because it spans files that
have no single owner — a claim about `Dockerfile` written in a test file is
invalidated by an edit its author never sees. Re-derive it with:

```bash
grep -rnE 'pnpm +(install|i|add|update|up|import)\b' \
  Dockerfile .github README.md AGENTS.md .claude/skills docs/test-database.md \
  scripts src/lib \
  --exclude='*.test.ts' | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|#)'
```

**The path list is `.github`, not `.github/workflows`.** The CI install moved
out of the workflows and into `.github/actions/setup-pnpm/action.yml`, and a
census scoped one directory too narrowly would have reported the install
disappearing rather than moving. Same reason `.claude/skills` and
`docs/test-database.md` are here: those three sites instruct the worktree
install (*The door npm did not have*, above), so they run one as surely as
`README.md` does.

Both filters are load-bearing. Without `--exclude`, the census test file's
fixtures and docblock dominate the output; without the second `grep`, every
comment discussing a command counts as running one.

**The second filter is anchored, and that anchor is the whole point.** An
unanchored `:[[:space:]]*(//|\*|#)` matches a colon *anywhere* on the line, so
`https://` matches it — and a real
`RUN pnpm install --registry https://registry.npmjs.org` would vanish from the
census meant to reveal it. That is not hypothetical: this file shipped the
unanchored version first, back when the command it protected was `npm`'s.
Checking a filter against today's output only shows it keeps what is already
there; feed it a line it must **not** drop.

Measured 2026-09-10, the command returns **10 lines — 9 invocations, plus the
`console.log` in `scripts/worktree-setup.ts` that names the call on the line
below it**:

| Where | Invocations | Notes |
|---|---|---|
| `.github/actions/setup-pnpm/action.yml` | 1 | **the whole of CI's installing.** Six jobs call this composite action; it is one install written once, not six copies of one |
| `Dockerfile` | 1 | in the `deps` stage; `build` and `migrate` are `FROM deps` and inherit the layer rather than re-running it |
| `README.md` | 1 | step 1 of local setup |
| `AGENTS.md` | 2 | the quick-start block, and the worktree probe recipe under *Mutation testing protocol* |
| `.claude/skills/verify/SKILL.md` | 1 | the worktree bootstrap's mandatory first step |
| `.claude/skills/solve-issue/SKILL.md` | 1 | the same step, in the issue workflow |
| `docs/test-database.md` | 1 | the same step, in §5 |
| `scripts/worktree-setup.ts` | 1 | the only one in imperative code, and the only one a test enforces |

Which job owns which install is a separate claim from how many there are, and
the census line above cannot answer it: an install carries no job name, only
a line number a hundred lines below the `jobs:` key it belongs to. Since the
install moved into a composite action, the thing to order per job is the call
to that action. This does it, and it answers the ordering question in the
same pass:

```bash
awk 'FNR == 1                { job = "-" }
     /^  [a-z][a-z0-9-]*:$/  { job = $1; sub(/:$/, "", job) }
     /^[[:space:]]*#/        { next }
     /uses: \.\/\.github\/actions\/setup-pnpm/ { print FILENAME ":" FNR "\tSETUP-ACTION\t" job }
     /(^|[^[:alnum:]._-])pnpm[[:space:]]/ {
       if ($0 ~ /pnpm[[:space:]]+(install|i|add|update|up|import)([[:space:]]|$)/) kind = "INSTALL"
       else kind = "pnpm-call"
       print FILENAME ":" FNR "\t" kind "\t" job
     }' \
  .github/workflows/ci.yml .github/workflows/e2e-flake-repro.yml \
  .github/actions/setup-pnpm/action.yml
```

**The pattern is every `pnpm ` call, not `pnpm (run|exec|dlx) `.** The
narrower one was blind to the bootstrap's own `pnpm --version` and `pnpm
store path` — which is to say, blind to exactly the two calls that decide
whether the ordering argument below holds. A filter that cannot see the step
it exempts is not evidence about that step. Comment lines are skipped
instead, and the action file's own `description:` prose contributes one row
of noise that is neither.

Measured 2026-09-10: `SETUP-ACTION` at `ci.yml` lines 49, 95, 136, 214 and
316 — `checks`, `test-components`, `test-unit`, `test-integration`,
`test-e2e` — and `e2e-flake-repro.yml:118` in `repro`; in every one of the
six it precedes that job's first `pnpm-call` row. Inside the action itself
the only `INSTALL` row is line 88, and every `pnpm-call` row above it is the
`pnpm --version` / `pnpm store path` bootstrap or one of the two shell guards
quoting them. That ordering is what makes `verifyDepsBeforeRun: error` (see
*The rule*) cost CI nothing.

**The documentation sites are in this table too.** #540 converted `README.md`
and `AGENTS.md` to `pnpm install --frozen-lockfile`, and the worktree
bootstrap added three more, so the grep above finds them all the same way it
finds every other path. Nothing checks them mechanically, though — a `grep`
in a contributor's head is what maintains them, which is why the command is
here rather than the number alone, and why this file said `npm install` (not
even `npm ci`) until #532 the last time the two drifted apart. A line-wrapped
instruction is the failure mode to watch: `docs/test-database.md`'s went
missing from this census the moment `pnpm` and `install` landed on separate
lines.

## What pnpm's node_modules layout changes

**A top-level `node_modules` now resolves only DIRECT dependencies.** pnpm
links just what `package.json` declares into `node_modules/`; everything
transitive lives in `node_modules/.pnpm` and is reachable only from the
package that asked for it. npm hoisted the lot, so a bare `require('x')`
against the repo's `node_modules` used to work for packages nothing here
declares.

This bites scripts run from outside the repo with
`NODE_PATH=<repo>/node_modules`. Measured 2026-09-10 from `/tmp`:

```bash
for m in playwright @playwright/test @prisma/client typescript; do
  NODE_PATH=/path/to/fair.yoga/node_modules \
    node -e "try{require.resolve('$m');console.log('$m RESOLVES')}catch(e){console.log('$m '+e.code)}"
done
```

`@playwright/test`, `@prisma/client` and `typescript` resolve — all three are
in `package.json`. Bare `playwright` answers `MODULE_NOT_FOUND`: it is
`@playwright/test`'s dependency, not this repo's. Spell the direct package,
or install the tool where the script lives.

## What is enforced, and what is not

`src/lib/script-install-census.test.ts` fails the build when imperative code
under `scripts/` or `src/lib/` runs an install that is not
`pnpm install --frozen-lockfile`. Unlike `npm ci`, pnpm's lockfile-exact
install is a **flag**, not a subcommand, so the guard's predicate has two
parts: the command must start with the install family
(`install`/`i`/`add`/`update`/`up`/`import`), restricted further to
`install`/`i`, **and** `--frozen-lockfile` must appear somewhere after it.
Either half missing is a violation — a bare `pnpm install` fails it exactly
as a `pnpm add` would.

It parses each file and reads the command out of `child_process`-shaped
calls, including the argv form — `spawnSync('pnpm', ['install',
'--frozen-lockfile'])`, where the subcommand sits outside the first argument.
Matching is by callee **name**, though, and that bounds the coverage. The one
argv-shaped **`pnpm`** call this repo has is invisible to the guard:

```bash
grep -rnE "(exec|execSync|execFile|execFileSync|spawn|spawnSync|[A-Za-z]+Fn)\('[^']+', \[" \
  scripts src/lib --include='*.ts' --exclude='*.test.ts'
```

Measured 2026-09-10, three hits. Two are `side-effects.ts`'s `execFileSync`
calls to `lsof` and `ps` — argv-shaped, but their callee **is** on the list,
so the guard sees them fine and drops them only because `lsof` is not an
install. The third, `dev-server.ts:17`, is the invisible one, and it escapes
three separate ways: its callee is an injected `spawnFn` parameter, that
parameter's default is a renamed import, and `pnpm exec` is not
install-family in the first place. The test's own docblock is the authority
on the rest of the blind spots — a renamed or injected callee, an
interpolated command, a command whose `pnpm` is not immediately followed by
the subcommand, `pnpm dlx`, anything inside a shell script, and any install a
dependency performs itself.

`src/lib/pnpm-policy.test.ts` is the second guard, and it covers what CI
cannot. Three of the four settings below are gated by CI as a by-product of
what CI does; `verifyDepsBeforeRun` is not and structurally cannot be, because
every job installs before its first `pnpm run` — the very ordering that makes
the setting free. Delete the line and CI stays green. Worse, pnpm reads these
settings only from `pnpm-workspace.yaml`: moved into a `.npmrc` or under
`package.json`'s `pnpm` key they are ignored with no diagnostic, which is
what a contributor who hits `ERR_PNPM_VERIFY_DEPS_BEFORE_RUN` and relocates
them plausibly does. So that test asserts presence, values, and the absence of
both wrong homes, in one comparison that reports the whole object.
`src/lib/lockfile-policy.test.ts` reads a real committed file the same way —
see below for what it guards and why its own gap is different from the four
settings here.

Nothing enforces the declarative paths (`Dockerfile`, the workflows) or the
documentation — only a reviewer reads them. They were correct when measured;
the table above and its command are what make a regression visible.

**`src/lib/lockfile-policy.ts` enforces the registry-source and
integrity-hash checks #534 asked for** — every `pnpm-lock.yaml` package
resolves from the plain registry (no git/tarball/local source), and every
resolution carries an integrity hash — by reading the
lockfile directly rather than a `pnpm-workspace.yaml` setting. It parses the
lockfile's two concatenated YAML documents (see *The two-document lockfile,
and why Dependabot still reads it*, below) and flags any package whose
resolution is missing `integrity` or carries a git/tarball/local-source
marker instead of a plain registry one. `scripts/check-lockfile.ts` runs it
as `pnpm run check-lockfile`, a blocking step in `ci.yml`'s `checks` job.

**Why "pin to `registry.npmjs.org`" became "reject a non-registry resolution
shape".** The issue's original ask was written against npm's
`package-lock.json`, where every entry carries a literal `resolved:
"https://registry.npmjs.org/..."` URL. `pnpm-lock.yaml` v9 has no such field
for a plain registry entry — the registry is implicit, and the only way an
entry can name a *different* source is via one of the markers
`NON_REGISTRY_MARKERS` checks for in `src/lib/lockfile-policy.ts` (a
git-hosted, tarball-URL, or local-directory shape). Measured by adding a
`github:`-sourced dependency to a scratch project; pnpm wrote:

```yaml
lodash@https://codeload.github.com/lodash/lodash/tar.gz/f299b52f39486275a9e6483b60a410e06520c538:
  resolution: {gitHosted: true, integrity: sha512-efBiOJ+8VBM1YBhMBYwxS694ynOHtSIe8zadaogd9mpQ7NZ0m5wtGY1j2N2csRA26uVp7Kfuci1QIPP7HQZLZg==, tarball: https://codeload.github.com/lodash/lodash/tar.gz/f299b52f39486275a9e6483b60a410e06520c538}
```

Banning every such marker is the exact structural proxy this lockfile format
allows for "pinned to the registry".

Measured 2026-09-10 against the committed lockfile: **697 entries** (9 in the
`packageManagerDependencies` document, 688 in the app-graph document — the
same 697 total `pnpm audit signatures` reports), **zero violations**.
Re-derive the aggregate with `pnpm run check-lockfile`; re-derive the 9/688
split itself, independently of the checker, by counting `resolution:` lines
per `---`-delimited document:

```bash
awk '/^---$/{n++; next} /resolution:/{c[n]++} END{for (i=1;i<=n;i++) print "doc" i ":", c[i]+0}' pnpm-lock.yaml
```

The checker was mutation-tested three ways: replacing one entry's resolution
with a `tarball:` pointing off-registry (caught, reported as
`non-registry-source` naming the mutated package); reshaping the `packages:`
section itself — renaming the header and, separately, reindenting one
entry's key line — to simulate a future pnpm lockfile-format change the
parser can no longer read (both silently dropped entries rather than
erroring); and truncating the file to nothing, which drives both the parsed
count and a naive raw count of `resolution:` lines to zero at once — the one
case in which a raw-count comparison alone agrees with the parser and hides
the failure.

`checkParserCoverage` (`src/lib/lockfile-policy.ts`) is the exported,
unit-tested function `scripts/check-lockfile.ts` calls to guard against all
three. It counts lines containing the literal string `resolution:`
independently of the parser, and reports `ok: false` whenever
`parsePackageResolutions` returns fewer entries than that raw count (the
format-drift case above) — or fewer than `MIN_EXPECTED_LOCKFILE_ENTRIES`
(100), the floor that catches the all-the-way-to-zero case a raw-count
comparison by itself cannot, since an empty or `packages:`-less lockfile
parses to zero entries and a naive count over the same text also lands on
zero. The same per-entry gap the raw count already covered still holds — a
`resolution:` line matched while no key is pending is dropped by the parser
rather than counted, and the raw count still includes the orphaned line, so
the mismatch still fires.

`src/lib/lockfile-policy.test.ts` also reads this real lockfile directly (the
same pattern `src/lib/pnpm-policy.test.ts` uses for `pnpm-workspace.yaml`,
above) and asserts a floor of `MIN_EXPECTED_LOCKFILE_ENTRIES` on the entry
count plus zero violations, alongside dedicated `checkParserCoverage` tests
covering the real lockfile (`ok: true`), an empty one (`ok: false`), and an
entry count that is nonzero but still under the floor (`ok: false`). Its gap
is narrower than the four `pnpm-workspace.yaml` settings' guard, though:
`check-lockfile` already runs as its own blocking CI step, so this test
isn't covering something CI structurally can't reach. What it adds is
permanence — the mutation testing above is what first proved the parser
reads the real file's format correctly, and these tests are what keep that
proof standing on every `pnpm test` rather than leaving it a claim about a
run nobody can rerun.

**Signature verification is a blocking CI step, not just an available
capability.** `pnpm audit signatures` runs in `ci.yml`'s `checks` job — the
signature-verification step #534 asked for. Measured 2026-09-10: `audited
697 packages` / `697 packages have verified registry signatures`, exit 0 —
same count as above, since it audits every installed package. Unlike `pnpm
audit --audit-level=high` next to it, this reports a property of the
packages actually locked rather than the state of an advisory database, so
it blocks without going red on a PR that didn't touch dependencies —
barring a registry outage or rate-limit, since unlike the lockfile-shape
check above, this step fetches signature data over the network.

## What pnpm enforces that nothing did before

Four settings, all of them living only in `pnpm-workspace.yaml` and read
**nowhere else** — not in `.npmrc` (kebab-case or camelCase), not under
`package.json`'s `pnpm` key. Nothing under `npm ci` had an equivalent to any
of them. `verifyDepsBeforeRun: error` is covered under
[The rule](#the-rule) above, beside the hazard it closes; the other three are
here.

**`minimumReleaseAge: 10080`** (seven days, in minutes) rejects a lockfile
that resolves any package to a version published more recently than the
cutoff. It is a **lockfile policy verification, not a download gate** — the
distinction matters because it decides what the setting actually protects
against. Measured by deliberately setting the cutoff far enough back that
every resolved version violates it (`minimumReleaseAge: 5256000`, ~10 years)
and running `rm -rf node_modules && pnpm install --frozen-lockfile`: pnpm
prints `Verifying lockfile against supply-chain policies (688 entries)...`,
clones every package into the content-addressable virtual store
(`node_modules/.pnpm` — 572 directories, hundreds of megabytes, confirmed on
disk with `ls node_modules/.pnpm | wc -l` in exactly that blocked state), and
only *then* fails with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`:
`677 lockfile entries failed verification`, of which it prints **20 by name
and then `…and 657 more`**. The count is diagnostic; the listing is not, so
a real violation is read off the twenty that happen to sort first. Crucially,
the root-level `node_modules/`
never gets its package symlinks (`node_modules/next` etc. do not exist
afterward) and no lifecycle script runs — so nothing is *importable*, but the
package contents themselves are already unpacked on disk before the command
exits 1. Sufficient for a CI gate, which only reads the exit code; **not**
what stops a fresh dependency's install-time code from executing on a
contributor's own machine.

**`strictDepBuilds: true` + `allowBuilds`** is what stops that. Any
dependency that reaches this repo with a build/install script and no entry in
`allowBuilds` **errors the install** — on a laptop, not only in CI.
`allowBuilds` grants four packages, and every one of them is live:
`@prisma/engines`, `esbuild`, `prisma`, `unrs-resolver`. `@prisma/client` is
not among them; why pnpm never gates it is re-derived below.

**`strictDepBuilds` is written out rather than left to the default**, for the
reason the census guard's docblock gives about `--frozen-lockfile`: a default
is a claim about pnpm's behaviour that nothing in this repo tethers. Were it
ever false, `Ignored build scripts: …` would be a warning, the install would
exit 0, and `allowBuilds` would quietly become an advisory list. Writing it
costs nothing and fails loudly in the other direction too — because
`packageManager` is pinned, a key pnpm later renames or drops is a hard
`ERR_PNPM_UNRECOGNIZED_WORKSPACE_SETTINGS` rather than a silent no-op. That
it is a recognised key today is measured the same way: a clean tree carrying
the line loads its config and installs, exit 0.

**`fsevents` is deliberately not in that list.** It was there — inherited
from the npm-era `hasInstallScript` census below, which counts declarations
rather than what pnpm blocks. Entries here are asymmetric: a *missing* one
fails closed
(`ERR_PNPM_IGNORED_BUILDS`, exit 1, naming the package), while a *stale* one
is a standing silent grant — pnpm emits no "unused `allowBuilds` entry"
diagnostic, so nothing would ever retire it. The day some future `fsevents`
adds a `postinstall`, an entry left in place executes it with no prompt, no
error and no diff. Removed, that same day is a failed install that names the
package and asks a person. So the list is kept to what pnpm actually blocks.

Re-derive the set pnpm actually requires — not the same as reading the
allowlist back to itself — with a clean install against an emptied map
(`allowBuilds: {}`; an *incremental* install won't re-flag packages already
built, so `node_modules` must go first):

```bash
rm -rf node_modules && pnpm install --frozen-lockfile
```

Measured 2026-10-29 against today's lockfile (Prisma 7.10.1), this blocks
**four** packages, reported both in the error (`Ignored build scripts:
@prisma/engines@7.10.1, esbuild@0.28.1, prisma@7.10.1, unrs-resolver@1.11.1`)
and afterward in `node_modules/.modules.yaml`'s `ignoredBuilds` array —
exactly the four `allowBuilds` grants, with `@prisma/client` and `fsevents`
among neither. `@prisma/client@7.10.1` declares no
`preinstall`/`install`/`postinstall` script, so it is not gated. Both
`fsevents` versions this lockfile resolves (`2.3.2`, `2.3.3`) declare no
`install`/`preinstall`/`postinstall` script and ship a prebuilt native binary,
so pnpm's own build-script detector never gates it on this platform.

Run this against a scratch tree (`git archive HEAD | tar -x -C "$T"`), not
the working checkout: `rm -rf node_modules` there takes down whatever is
running out of it, and a blocked install rewrites `pnpm-workspace.yaml` (see
below).

An earlier **six**-package figure traces back to npm's `package-lock.json`,
whose `hasInstallScript` census this repo used before the migration. **It was
six, not the seven #534's body claims** (`sharp` was in that count but
declares no install script). That lockfile is deleted at HEAD, so re-derive
it from the last commit that carried one:

```bash
git show a6758edc:package-lock.json | node -e 'let s="";process.stdin.on("data",d=>s+=d)
  .on("end",()=>{const p=JSON.parse(s).packages;
  const hits=Object.keys(p).filter(k=>p[k].hasInstallScript);
  console.log(hits.length); for (const h of hits) console.log("  ", h || "(root)");});'
```

9 entries, minus 1 for this repo's own root (`postinstall: prisma generate`),
minus 2 for `fsevents`'s nested duplicate resolutions under `tsx` and `vite`,
leaves 6. That census has no direct pnpm equivalent — `pnpm-lock.yaml` does
not carry a per-package install-script marker the way `package-lock.json`
did — which is why the re-derivation above runs the install itself rather
than reading a lockfile field.

Placeholder values fail closed, and there is no filesystem check that can
substitute for actually running the install. Setting a single package's
value to the exact placeholder text pnpm itself writes (see below) —
`esbuild: set this to true or false` — and reinstalling clean reproduces the
same `ERR_PNPM_IGNORED_BUILDS`, naming only that package
(`Ignored build scripts: esbuild@0.28.1`), exit 1. Setting it to `esbuild:
true` installs clean, exit 0. **There is no filesystem oracle for this on
arm64**: the optional `@esbuild/darwin-arm64` package ships esbuild's native
binary (`bin/esbuild`) regardless of whether esbuild's own script ran — it is
present in `node_modules/.pnpm/@esbuild+darwin-arm64@0.28.1` either way. The
exit code is the only contract; checking whether a binary exists on disk
proves nothing.

**pnpm 12 writes to this file itself during a blocked install.** Running
`pnpm install --frozen-lockfile` with `allowBuilds` emptied does not just
fail — it rewrites `pnpm-workspace.yaml`, inserting a placeholder line per
blocked package: `<pkg>: set this to true or false`. A reader unfamiliar
with this will reasonably read the diff as tampering — an unexplained edit to
the supply-chain policy file, arriving during an install. It is pnpm's own
prompt for a decision, surfacing every implicated package by name so the
maintainer only has to change `set this to true or false` to `true` or
`false`. Restore the file and decide deliberately; do not commit the
placeholders.

**No setting here is fully tethered, but not in the way that might be
assumed.** A setting placed in the **wrong file** gets nothing at all:
`.npmrc`'s `strict-dep-builds=false`, sitting next to a repo that also has
`esbuild` unapproved in `pnpm-workspace.yaml`, changes nothing — the install
still fails with `ERR_PNPM_IGNORED_BUILDS` for `esbuild`, no warning that the
`.npmrc` line was ever read. A **mistyped top-level key inside
`pnpm-workspace.yaml`**, on the other hand, is caught immediately: both a
near-miss (`minimumReleaseAg`) and a nonsense key
(`totallyMadeUpSetting`) make pnpm refuse to run at all —
`ERR_PNPM_UNRECOGNIZED_WORKSPACE_SETTINGS`, naming the key and, for the
near-miss, suggesting the correct spelling — exit 1, before any install
step runs.

**`packageManager` is what makes that a hard error rather than a `[WARN]`**,
and pnpm says so itself in the `help:` line it prints — *"The project pins
pnpm to a version the running pnpm satisfies, so these settings cannot be
meant for a different pnpm version."* Without a pin the key might belong to
some other pnpm version, and warning is the only honest answer. Isolate it on
a clean tree (`git archive HEAD | tar -x -C "$T"`), changing that one field
and nothing else:

```bash
printf '\nminimumReleaseAgeTYPO: 10080\n' >> pnpm-workspace.yaml
pnpm install --frozen-lockfile; echo "pinned exit=$?"
node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));
  delete p.packageManager; fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")'
corepack pnpm@12.3.4 install --frozen-lockfile; echo "unpinned exit=$?"
```

Measured 2026-09-10: pinned, `ERR_PNPM_UNRECOGNIZED_WORKSPACE_SETTINGS`,
**exit 1**; unpinned, `[WARN] … were ignored: "minimumReleaseAgeTYPO" (did
you mean "minimumReleaseAge"?)`, **exit 0**. The second command names its
pnpm version on purpose — a bare `pnpm` there runs a *different* pnpm
(corepack falls back to its own default, 10.33.2 on this machine), which
would confound the version with the pin and prove nothing. This repo pins
`packageManager`, so its key names are tethered: a typo is a failing build,
not a silent no-op.

**The pin also decides WHICH pnpm reads this file at all, and that is the
larger stake.** Measured 2026-09-10 on a two-package scratch project carrying
`minimumReleaseAge: 5256000` and a lockfile that violates it:
`pnpm@12.3.4 install --frozen-lockfile` prints `Verifying lockfile against
supply-chain policies` and exits **1**; `pnpm@10.33.2` — corepack's own
fallback default on this machine — performs no lockfile policy verification
at all and exits **0**. (pnpm 10 does honour `minimumReleaseAge` while
*resolving* a fresh install; it is the frozen path, the one CI and every
contributor take, where it checks nothing.) The lockfile format is no
backstop either: pnpm 10 read the pnpm-12 two-document lockfile without
complaint. Nobody has to delete anything to reach that state — a standalone
or global pnpm ahead of the corepack shim on PATH will do, and its
`pnpm install --frozen-lockfile` still succeeds, so the census guard is
satisfied too. What a maintainer observes is a fully green run.
`.github/actions/setup-pnpm` therefore compares `pnpm --version` against the
pin and fails the job on a mismatch, and `src/lib/pnpm-policy.test.ts` pins
the field's shape for laptops, where no runner is checking anything.

**The two-document lockfile, and why Dependabot still reads it.** With
`packageManager` set, pnpm 12 writes `pnpm-lock.yaml` as *two* YAML documents:
the first holds `packageManagerDependencies` (pnpm itself and its `@pnpm/exe.*`
binaries), the second the real graph. pnpm 11 wrote one. That shape decides
whether an outside tool sees this repo's dependencies at all, and the failure
mode is silence rather than an error, so it is measured here rather than
assumed. Measured 2026-09-10 against the committed lockfile:

| Reader | Result |
|---|---|
| `js-yaml` `load()` (single-document) | **throws** — `expected a single document in the stream, but found more` |
| Ruby `YAML.load_file` (Psych) | **silently returns document 0** — 0 dependencies, 0 devDependencies, no error |
| `js-yaml` `loadAll()` | both; document 1 holds 12 dependencies, 24 devDependencies, 688 packages |
| pnpm's own reader (`pnpm list --depth 0 --json`) | 12 dependencies, 24 devDependencies |

Re-derive the middle two with:

```bash
ruby -ryaml -e 'd=YAML.load_file("pnpm-lock.yaml"); i=d["importers"]["."]; \
  puts "deps=#{(i["dependencies"]||{}).size} dev=#{(i["devDependencies"]||{}).size}"'
pnpm list --depth 0 --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{ \
  const j=JSON.parse(s)[0]; console.log(Object.keys(j.dependencies||{}).length, Object.keys(j.devDependencies||{}).length)});'
```

The Ruby row is the one that would have mattered, because dependabot-core is
Ruby: a parser taking document 0 reports zero dependencies with no error,
which is indistinguishable from "nothing to update" and would go unnoticed at
`interval: monthly`. **It does not take that path.**
`npm_and_yarn/lib/dependabot/npm_and_yarn/file_parser/pnpm_lock.rb` shells out
to a JavaScript helper — `SharedHelpers.run_helper_subprocess(function:
"pnpm:parseLockfile", …)` — so the file is read by pnpm's own reader, the one
that wrote the format. No Ruby YAML is involved. That is why this repo does
not need a manual Dependabot trigger after a pnpm major bump; re-check the
parser, not the calendar, if the format changes again.

**The integrity hash is verified on first download, not on every run.**
Corepack keys its cache by name and version; a `COREPACK_HOME` that already
holds the version is reused without re-comparing the hash. Measured against a
`packageManager` field whose hash was replaced with 128 zeros: with the warm
default cache, `corepack pnpm --version` prints `12.3.4`, **exit 0**, no
warning; with `COREPACK_HOME` pointed at an empty directory, the same command
fails with `Error: Mismatch hashes. Expected 000…, got 961aa41f…`, **exit
1**. CI runners and Docker build stages are always cold, so there the hash is
a real gate; a developer laptop after its first install is not. Corepack is
still the right bootstrap — `pnpm/action-setup` and `npm i -g pnpm` verify
nothing on any path.

Three environment variables switch corepack's checks off with no other
signal, which is worth knowing when reading a runner log that looks fine:
`COREPACK_ENABLE_PROJECT_SPEC=0` (ignore `packageManager` entirely — the
fallback-version path above), `COREPACK_ENABLE_STRICT=0` and
`COREPACK_INTEGRITY_KEYS=0`.

A mistyped **package name inside `allowBuilds`** (`esbulid` for
`esbuild`) gets no such diagnostic — pnpm doesn't recognise it as an unused
key, it just never grants the real package permission, which still fails
closed (`ERR_PNPM_IGNORED_BUILDS` naming `esbuild`), just without a hint that
the cause was a typo rather than an intentional omission. So the honest
summary is: a mistake *inside* the right file is either caught by pnpm's own
schema validation (top-level keys) or fails safe by default (an unrecognised
`allowBuilds` entry); a mistake of **placement** — the right setting in the
wrong file — is invisible to everyone. The mutation tests above are what
prove any of this live; the file's mere existence proves nothing.

**`permissions` is a fifth key in that file, and a recorded decision rather
than a control.** From pnpm 12.28 a dependency can ask for more than a build
script: `fallow` ships agent skills, and pnpm installs those only once they
are approved. Measured 2026-12-10 on `pnpm@12.28.0`: left undecided, every
install prints `Packages awaiting approval: fallow skills` and exits **0**,
with nothing installed — so, unlike a missing `allowBuilds` entry, an
undecided request does not fail closed loudly, it nags. `pnpm approve
'!fallow'` wrote `permissions: { fallow: { skills: false } }`, after which
`pnpm permissions list` shows it under *Denied* and the notice is gone.
Re-derive the current state with `pnpm permissions list`.

## Known advisories, and why the advisory audit step does not block

`ci.yml` runs `pnpm audit --audit-level=high` with `continue-on-error: true`.
The census belongs here rather than beside that step for the same reason the
install census does: what it counts lives in `pnpm-lock.yaml`, and a new
advisory published against an unchanged tree falsifies it without anyone
editing the workflow.

**`pnpm audit --json` returns npm's *v6* audit shape, not v7+'s.** Top level
is `{ advisories, metadata }`, where `advisories` is keyed by numeric
advisory id — there is no top-level `vulnerabilities` object to iterate, so
the old one-liner's `Object.entries(j.vulnerabilities)` throws `TypeError`
on `undefined` rather than reporting zero. Re-derive with:

```bash
pnpm audit --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const j=JSON.parse(s);
  console.log(JSON.stringify(j.metadata.vulnerabilities));
  for (const a of Object.values(j.advisories))
    console.log(a.module_name, a.severity, a.vulnerable_versions, "->", a.patched_versions);});'
```

Add `--prod` for the production dependency tree (pnpm's equivalent of npm's
`--omit=dev`); `--audit-level` is also supported and is what `ci.yml` uses.

**`metadata.vulnerabilities` and npm v7+'s field of the same name count
different things — confirmed, not assumed.** Measured 2026-09-10: the whole
tree returns `{moderate:4, high:11, critical:0}`, summing to **15**, which is
exactly `Object.values(advisories).length`. pnpm's count is **one entry per
(vulnerable version range, advisory) pair** — `brace-expansion` alone
contributes 5 of the 15 against just **3** distinct GHSAs, because two of
those three are reported once per resolved major version; `js-yaml` and
`browserslist` contribute 2 apiece, there from two distinct GHSAs each. So
the pairs are what the total counts, and the GHSAs are fewer — group the
`--json` output by `module_name` and by `github_advisory_id` to see both.
npm v7+'s `vulnerabilities`
object, by contrast, is *keyed by package name* (`Object.entries` over it, as
this file's previous one-liner did) — structurally one entry per distinct
vulnerable package, however many advisories affect it. This is why this
document's previous measurement (npm, 2026-09-09) read **12** against today's
**15**: not three new advisories on an unchanged tree, but two things at
once — a different denominator (9 distinct packages are flagged today, not
12), *and* a genuinely different vulnerable set than a day earlier. The
`prisma`/`@prisma/config` advisory that dominated the old production table is
gone entirely from today's output (no finding at any severity), while
`brace-expansion` and `js-yaml` — absent from the old table — now carry fresh
GHSAs against both. Advisory databases change under an unchanged lockfile;
that is the whole reason this census lives here rather than in a comment.

Add `--prod` for the production dependency tree. Measured 2026-09-10: `{
moderate: 1, high: 4, critical: 0 }`, summing to **5** — this figure agrees
with the npm-era measurement's production count exactly (1 moderate + 4
high), even though the whole-tree number moved.

Measured 2026-10-23, after the `next` 16.4.1 / `sharp` 0.35.5 bump: whole
tree `{ low: 4, moderate: 15, high: 15, critical: 0 }`; `--prod` `{ high: 1 }`
— `deepmerge-ts` alone, which `@prisma/config@6.19.3` pinned exactly to
`7.1.5` below the patched `>=8.0.0`.

Measured 2026-10-28, after the Prisma 7.10.1 bump: whole tree `{ low: 4,
moderate: 19, high: 19, critical: 0 }`; `--prod` `{ high: 1 }` — `zod` alone
(GHSA-mrhx-c7xc-m3w5, `<4.6.6`). `deepmerge-ts` is gone from it:
`@prisma/config@7.10.1` resolves `deepmerge-ts@8.0.2`.

Measured 2026-10-28, after the `zod` 4.6.7 bump (#928): whole tree `{ low: 4,
moderate: 19, high: 18, critical: 0 }` — the zod finding was the one high it
lost; `--prod` every severity 0, no finding.

Measured 2026-11-24, after the `eslint` 9.39.5 / `vitest` 4.1.12 bump and a
`pnpm update <package> --depth 99` of every transitive package then flagged
whose dependent's range admitted the patch: whole tree `{ low: 0, moderate: 1,
high: 1, critical: 0 }`; `--prod` `{ high: 1 }` — `effect` alone
(GHSA-7589-6fvf-x4pw, `<=3.22.0`), published against an unchanged Prisma.

Measured 2026-12-10, before any change: whole tree `{ moderate: 2, high: 3,
critical: 1 }` — `cross-spawn@7.0.6` had gained one critical and two high
(GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f, all patched
by `7.1.1`), and `minimatch` a second moderate (GHSA-c859-jr93-m5j4). After
the `next` 16.5.0 bump and a `pnpm update cross-spawn --depth 99`, which
resolved `7.1.2`: whole tree `{ moderate: 2, high: 1, critical: 0 }` —
`minimatch` twice and `effect`; `--prod` reports no finding.

**`--prod` is a proxy for "could plausibly execute at runtime somewhere", not
a description of any image this repo builds.** Neither of the two stages
that ship matches it:

- The `runner` stage (`FROM base AS runner` in `Dockerfile`) is **narrower**. The only
  `node_modules` it gets is the one inside `.next-build/standalone`, which
  Next populates by tracing actual imports — so it holds far less than the
  production dependency tree. (It copies two other trees,
  `.next-build/static` and `public`; neither carries dependencies. `public/`
  holds the web app manifest's install icons and the website widget's
  compiled file (*The website widget*, below); the site icons are Next's
  file-based `app/icon.svg` convention. The `build` stage still creates
  `public/` before the copy, so the copy never depends on it; #543 has the
  history.)
  Check what is really in it with
  ```bash
  for p in nanoid baseline-browser-mapping postcss prisma @prisma/config deepmerge-ts effect browserslist @babel/core; do
    [ -d ".next-build/standalone/node_modules/$p" ] && echo "$p present" || echo "$p absent"
  done
  ```
  after a build — every one of them, `browserslist` and `@babel/core`
  included, comes back `absent`.
- The `migrate` stage (`FROM deps AS migrate` in `Dockerfile`) is **wider**. It is `FROM deps`, i.e.
  the same frozen `pnpm install --frozen-lockfile` as the `deps` stage with
  nothing filtered out, so it ships the entire tree — every devDependency
  included.

Read `--prod` as "could plausibly execute at runtime somewhere", and check
the image when the answer matters. `browserslist` is the case in point this
measurement turned up: it now shows up under `--prod` at all only because
`next` (a production dependency) ships `styled-jsx`, which declares
`@babel/core` as an *optional* peer dependency — `peerDependenciesMeta:
{ "@babel/core": { "optional": true } }` — and pnpm links that peer to the
`@babel/core` already present for the eslint/babel devDependency toolchain.
`pnpm why browserslist --prod` shows the resulting chain: `next → styled-jsx
→ @babel/core → @babel/helper-compilation-targets → browserslist`. Nothing on
that chain is a hard runtime dependency of `next`'s own code, and the
standalone-image check above confirms it: `browserslist` never reaches the
image that actually ships. It is exactly the situation this section already
warns about, from a fresh package.

**In the production dependency tree**, as of the 2026-11-24 measurement
above:

| Package | Reached through | Forward fix |
|---|---|---|
| `effect` | `@prisma/client` → `prisma` → `@prisma/config` | None short of a Prisma release: `@prisma/config@7.10.1` pins `effect` exactly to `3.20.0`, below the patched `>=3.22.1`. Absent from the `runner` image by the check above. |

Re-derive the "reached through" column with `pnpm why <package> --prod`, and
the dev-only paragraph below with `pnpm why <package> --dev` — these edges
rot faster than the totals do.

Most production findings are stale lockfile resolutions, not constrained
versions, and the distinction decides the fix, same as it did under npm —
only `pnpm audit` carries no `fixAvailable` object to read that distinction
off directly, so it is re-derived by hand: compare each dependent's declared
range (from its own `package.json` inside `node_modules/.pnpm`) against the
advisory's `patched_versions`. Where the range admits the patched version,
`pnpm update <package> --depth 99` clears it. Where that comparison fails — a
dependent pinning an exact version below the patch, as `@prisma/config@6.19.3`
did `deepmerge-ts` — the entry has no forward fix short of bumping the
dependent. An `overrides` block would work for a range and is the
wrong tool regardless: heavier, and pinned against a range that will drift.
Every version that update resolves still has to clear `minimumReleaseAge`.

**Dev-only** — `minimatch` 10.x (GHSA-g3hv-75wg-m249), through
`@typescript-eslint/typescript-estree`, whose `^10.2.2` range stops short of
the patched `>=11.0.1`, so it has no forward fix short of a typescript-eslint
release. It runs against this repo's own source on a developer's machine and
on CI, and the advisory is a denial of service that needs a hostile glob
pattern fed to the tool — which here would mean this repo's own files.

So the step reports real things, and none of them is a reason to stop a pull
request that did not cause them. What would change that: an advisory against
a package this app's *request path* actually executes, or any critical.
Either is a reason to fix rather than to note.

## The base image and the package manager binary

Two artefacts execute in every build and sat outside every control above:
`node:24-alpine` (the `Dockerfile`) and pnpm itself, bootstrapped via
`packageManager`. Neither is a lockfile entry, so `--frozen-lockfile`,
`minimumReleaseAge`, and `pnpm audit` have nothing to say about either.
#562. Reviewing #562's own PR turned up a third artefact in the same
class — `postgres:16-alpine`, then floating in six places, only two of
which were closable the same way at the time — covered separately below
under *The database image*.

### The base image

Covered two ways: one digest, tracked by one Dependabot entry.
`Dockerfile` has a single `base` stage — `FROM
node:24-alpine@sha256:ebfe2f…5ec1c1 AS base` (see the `Dockerfile` for the
full value) — that both `deps` and `runner` build from, so there is exactly
one line to bump rather than two that could drift apart by hand.
`.github/dependabot.yml` gained a `docker` ecosystem entry to move it.
Resolved 2026-09-30 straight from the registry rather than from whatever
happened to be cached locally:

```bash
TOKEN=$(curl -s "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull" \
  | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).token")
curl -sI -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.index.v1+json" \
  https://registry-1.docker.io/v2/library/node/manifests/24-alpine | grep -i docker-content-digest
```

That's the **manifest-list** digest — the response's `Content-Type` is
`application/vnd.oci.image.index.v1+json`, not a single platform's
`...image.manifest.v1+json` — which is the level that keeps the image
multi-arch; Docker resolves the right per-platform manifest under it at
pull time. Confirmed buildable both targets, 2026-09-30, against the
`node:24-alpine` digest: `docker build -t fairyoga .` and
`docker build --target migrate -t fairyoga-migrate .` both exit 0.

Neither half is enough alone. A digest pin with no tracking Dependabot
entry freezes the wrong content forever; a Dependabot entry with no digest
pin still lets the tag drift between its monthly checks — alpine variant
images get rebuilt for OS-level patches with no Node version change, so
`node:24-alpine` alone is a moving target even under active Dependabot
coverage. Together, the tag is pinned between commits and Dependabot is
what moves the pin — the same shape `--frozen-lockfile` already gives the
dependency tree.

**Going forward:** with a digest present, Dependabot's docker ecosystem
proposes the tag and its digest together on each check (confirmed against
current dependabot-core behaviour, 2026-09-15). Its `ignore` rule for `node`
ignores `version-update:semver-major`, so digest and same-major updates still
arrive monthly while a runtime major never does. Odd majors are never LTS, and
Corepack is not bundled from Node 25 on. A runtime major moves by a
deliberate issue. The npm entry ignores majors of `@types/node` for the same
reason, so the types move in the same PR as the image.

**What that ignore does and does not match** (source read 2026-09-30, in
dependabot-core): `common/lib/dependabot/config/ignore_condition.rb`
(`versions_by_type`) applies update types through the ecosystem's version
class, and `docker/lib/dependabot/docker/version.rb` reduces a tag via
`Tag#numeric_version` (suffix stripped). `24-alpine` therefore has the
segments `[24]`, and only a major bump is ignored; a digest update or a
same-major tag update is not matched. Re-derive by reading those two files at
the dependabot-core revision GitHub currently runs.

**Local Node range.** It lives in `package.json`'s `devEngines.runtime` with
`onFail: "error"`, not in `engines`: the `packageManager` pin (pnpm 12) does
not check the root project's `engines.node`, even with `engineStrict`, while
`devEngines` refuses both `pnpm install` and `pnpm run` on a Node outside the
range (`ERR_PNPM_BAD_RUNTIME_VERSION`); `onFail: "warn"` lets both through.
Measured 2026-09-30 on Node 22.22.2 against `^24.15.0`. Re-derive: put a
Node outside the range first on `PATH`, run `pnpm install --frozen-lockfile`
and check the exit code.

### Prisma's engine in the images

`docker-build` in `.github/workflows/ci.yml` starts both images far enough to
prove the Prisma client loads in the runner and the schema engine in the
migrate image, and runs every container with `--network none`.
Reason for the migrate image, measured 2026-10-29 on `node:24-alpine`, arm64,
Prisma 7.10.1: given network access, when the image's engine is missing,
Prisma downloads a replacement from `binaries.prisma.sh` into
`/root/.cache/prisma` and then reports P1001 anyway, so a P1001 check passes
without the image's engine ever having loaded. With `--network none` the same
image fails (`EAI_AGAIN` on `binaries.prisma.sh`, exit 1, no P1001).
Re-derive: build a scratch Dockerfile whose `migrate` stage `RUN rm`s the
engine (the schema engine under
`/app/node_modules/.pnpm/@prisma+engines@*/node_modules/@prisma/engines/schema-engine-*`
plus `rm -rf /root/.cache/prisma`; use `rm -v`, which must print the file it removed),
then run the CI migrate step with and
without `--network none`. In the runner, `--network none` is also what makes
pg's connect fail at once with `ENETUNREACH`, the code the probe asserts.

**What the runner carries** (#885, client engine plus `@prisma/adapter-pg`).
No Prisma `*.node`: the only native file in the image is sharp's
(`sharp-linuxmusl-arm64-<version>.node`), Next's image optimiser. The client
exists only inside the Next bundle; what it loads from outside is
`@prisma/client`'s client runtime and the query compiler's
`query_compiler_fast_bg.postgresql.js` and `query_compiler_fast_bg.postgresql.wasm-base64.js`,
and `pg` with the packages it depends on, all under `/app/node_modules/.pnpm`.
The adapter is bundled. The bundle reaches `pg` as a hashed external,
`pg-<hash>`, through the link
`/app/.next-build/node_modules/pg-<hash>` →
`../../node_modules/.pnpm/pg@<version>/node_modules/pg`, not through
`/app/node_modules/pg`: removing that top-level link leaves the client loading.
Measured 2026-10-29 in the runner image (`docker build -t fairyoga .`),
`node:24-alpine` arm64, Next 16.4.1, Prisma 7.10.1. Re-derive:

```bash
docker run --rm --entrypoint sh fairyoga -c "find / -name '*.node' -not -path '/proc/*' 2>/dev/null"
docker run --rm --entrypoint sh fairyoga -c "find /app/node_modules -maxdepth 4 -type d -path '*pg*'; ls -l /app/.next-build/node_modules"
docker run --rm --entrypoint sh fairyoga -c "find /app -name 'query_compiler*'"
```

The first prints sharp's one file; the second prints the `pg*` directories
under `.pnpm` and the `pg-<hash>` link; the third prints the two query
compiler files. The top-level-link claim: a scratch image `FROM fairyoga`
with `USER root` and `RUN rm -v /app/node_modules/pg`, then the CI runner
probe under `--network none`, still prints its success line. The remaining
lines come from a host build, not the image. Re-derive them after
`pnpm run build`:

```bash
grep -rhoE '@prisma/client[^"]*' .next-build/server --include='*.js' | sed -E 's/-[0-9a-f]{16}//' | sort -u
grep -nE '"(pg|@prisma/client)"' node_modules/next/dist/lib/server-external-packages.jsonc
```

The externals line prints `@prisma/client/runtime/client`,
`@prisma/client/runtime/query_compiler_fast_bg.postgresql.js` and
`@prisma/client/runtime/query_compiler_fast_bg.postgresql.wasm-base64.js`. The
jsonc prints its `"@prisma/client"` and `"pg"` lines: Next externalises both
by default, so the config sets no `serverExternalPackages`. The build log
carries no `pg-native` or `query_compiler` warning. Those two were measured
2026-10-29 on a host build, Next 16.4.1, Prisma 7.10.1.

**The runner probe.** Nothing outside the bundle can construct the client, so
`scripts/prisma-client-probe.cjs` boots the real `/app/server.js` with
`DATABASE_URL` at `203.0.113.1` (RFC 5737, unroutable) and waits for the
health route's log line whose `msg` is `health check: database probe failed`.
It passes only when that line's `err.type` is `PrismaClientKnownRequestError`
and its `err.code` is `ENETUNREACH`: the bundle constructed a client, the
client handed the query to the adapter, and pg tried the network. It reads
`type` and `code` because the log withholds a Prisma error's message. Measured
on the arm64 runner image, 2026-10-29, Prisma 7.10.1. CI's `docker-build` job,
which builds amd64, ran the same probe under `--network none` on PR #904's
first CI run (2026-10-18, run 39095238055), and it passed with `ENETUNREACH`.

A module missing from the bundle is recognised differently, because the error
it raises carries no code. The bundler wraps the failed load in its own
`Failed to load external module <name>: …` error, which is not a Prisma error
and is printed in full, so the probe looks for that text in the server's
output. The probe's two failures, measured on scratch images `FROM` the
runner, 2026-10-29, `node:24-alpine`, arm64, Prisma 7.10.1:

- **No `pg`**: `RUN` removing `/app/node_modules/.pnpm/pg@<version>` (the
  target of `/app/.next-build/node_modules/pg-*`). The server fails while
  loading its instrumentation hook (`Failed to load external module
  pg-<hash>: Error [ERR_MODULE_NOT_FOUND]: Cannot find package …`), never
  answers, and the probe exits 1 with
  `prisma-client-probe: a module failed to load at import, before the health route ran`.
- **No query compiler**: `RUN find /app -name 'query_compiler_fast_bg.postgresql.wasm-base64.js' -print -delete`
  (it must print one path). The server starts; the health route's query logs
  a plain `Error` with no `code` (`Failed to load external module @prisma/client-<hash>/runtime/query_compiler_fast_bg.postgresql.wasm-base64.js: Error: Cannot find module …`),
  and the probe exits 1 with
  `prisma-client-probe: the Prisma client could not load a module it imports lazily (the query compiler): the bundle is missing it`.
  So a `$queryRaw`, the health route's query, does load the compiler.

Any other probe line fails with
`prisma-client-probe: the health probe failed with type <type> and code <code>, expected PrismaClientKnownRequestError and ENETUNREACH`.

**The reserved-slug gate** in the migrate image runs its own query against the
same address; it prints the Known error with `code: 'ENETUNREACH'` and exits 1,
which CI asserts. Dropping the stage's `COPY src/services/reserved-slug-holders.ts`
makes it fail with `Error: Cannot find module '../src/services/reserved-slug-holders'`
and no `ENETUNREACH`, so the step fails. Measured 2026-10-18, arm64.

**Image sizes** (`docker image inspect -f '{{.Size}}' fairyoga fairyoga-migrate`,
arm64, 2026-10-18): runner 108,697,551 bytes before #885 and 101,134,549
after; migrate 442,044,754 before and 418,856,250 after. The runner's idle
memory after its first `/api/health` (`docker stats --no-stream`) went from
98.93 MiB to 107.1 MiB.

### The database image

`postgres:16-alpine` was found floating in **six** places, sweeping the
whole repo rather than trusting #562's own two-artefact framing:

```bash
grep -rn 'image:\|^FROM ' Dockerfile docker-compose*.yml .github/workflows/*.yml
```

`docker-compose.yml:6`, `docker-compose.prod.yml:12` (the **production**
database), and four GitHub Actions `services:` blocks —
`.github/workflows/ci.yml:172`, `:259`, `:361`, and
`.github/workflows/e2e-flake-repro.yml:87`.

**Two of the six are covered, the same way as the base image.**
`docker-compose.yml` and `docker-compose.prod.yml` are digest-pinned
(`sha256:cf78e7…fc20685`, resolved 2026-09-15 by the same registry command as `node`'s,
against `library/postgres`) and tracked by a new `docker-compose`
Dependabot ecosystem entry — a genuinely **separate** ecosystem from
`docker`, confirmed against GitHub's ecosystem support table: `docker`
scans `Dockerfile`s, `docker-compose` scans compose files, and neither
scans the other's format.

**Majors are not Dependabot's to propose.** The `docker-compose` entry ignores
`version-update:semver-major` for `postgres`, the same rule and the same tag
reduction as `node`'s (`16-alpine` has the segments `[16]`):
dependabot-core's `docker/lib/dependabot/docker_compose.rb` registers
`Dependabot::Docker::Version` as the `docker_compose` version class, so the
`node` paragraph's re-derivation applies unchanged. Digest and same-major
updates still arrive monthly. A Postgres major cannot read the previous
major's data directory, so it is a data migration, not an image bump: #604,
Dependabot's `16-alpine` → `18-alpine` PR, would have stopped the production
database on deploy (measured 2026-10-31; the findings are in #948). As a
second line, `deploy/deploy.sh` deploys a `db` image change only when it
provably keeps the major (DEPLOYMENT.md §6), and the upgrade itself is #949.
The four CI `services:` pins below are not involved: the freshness script
follows `16-alpine`'s own digest and never proposes a major.

**The remaining four — the CI workflow `services:` blocks — are now
covered a different way.** No Dependabot ecosystem scans a GitHub Actions
`services:`/`container:` image reference at all: `github-actions` scans
`uses:` action references only. This is an open upstream gap
([dependabot-core#5819](https://github.com/dependabot/dependabot-core/issues/5819),
still open as of 2026-09-15) — not a configuration mistake in this repo,
and not one this repo can fix directly. #603 closes it with a script
instead of a Dependabot entry, the same two-part shape used everywhere
else in this file: the four lines
(`.github/workflows/ci.yml:172,259,361`, `.github/workflows/e2e-flake-repro.yml:87`)
are now digest-pinned to the same `sha256:cf78e7…fc20685` the compose
files already carry, and `scripts/check-service-image-freshness.ts`
(`pnpm run check-service-image-freshness`, non-blocking in `checks` —
`ci.yml`) fetches the tag's current digest from the registry and
reports when it no longer matches the pin — a scripted stand-in for
the Dependabot PR this ecosystem gap can't produce. The fetch itself
only resolves against Docker Hub (`registry-1.docker.io`): a reference to any other registry —
including one with an explicit host and port — parses fine but its
freshness check is silently skipped (logged as "could not reach the
registry", not a crash or a false-stale); not a live concern today, since
every image this repo pins this way is the unnamespaced `postgres` image
from Docker Hub, but worth knowing before pinning a differently-sourced
image the same way.

All six `postgres:16-alpine` locations are covered now: two by the
`docker-compose` Dependabot ecosystem, four by this script (2 + 4 = 6).

Mutation-tested 2026-09-15: corrupting one pinned digest's last hex
character made the script report that one location stale (exit 1) while
the other three still reported fresh, then restoring it returned all
four to fresh. A reference reverted to a floating tag (no `@sha256:…`
suffix) is reported as "not digest-pinned" and also exits 1 — confirmed
against the real files before this same change pinned them. A third path
is neither of those: an unreachable registry is not treated as stale —
the script logs the skip and returns (exit 0) for that image group,
distinct from the exit 1 used only once a mismatch or an unparseable pin
is confirmed, the same distinction `check-package-manager-freshness.ts`
makes for the pnpm pin. A skip is not silent, though: the script logs it
as a GitHub Actions `::warning::` annotation, so it surfaces on the step
in the Checks UI even while the exit code stays 0 — and if every image
group was unreachable in a given run, one further `::warning::` line says
so explicitly, since that run verified nothing at all.

#611 narrowed `checkGroups`'s catch further: `fetchLatestDigest` throws
`RegistryUnreachableError` (`service-image-registry.ts`) for its four
documented failure points and for a connection failure at any `fetch()`
or response-body-read step (DNS failure, connection refused, the 5s
`AbortSignal.timeout` firing, a reset mid-transfer) — only that type
routes to the skip-and-warn path above. The one exception is a
`SyntaxError` from an auth response body that isn't valid JSON, which
propagates out of `checkGroups`, out of `main()`, to `main().catch`
(`scripts/check-service-image-freshness.ts`) instead of being folded
into the same "registry unreachable" warning a genuine outage gets.
`main().catch` now also emits a `::error::` annotation before exiting
1, since the CI step itself is `continue-on-error: true` (`ci.yml`) —
without one, an unexpected failure here would be *less* visible in
the Checks UI than the skip path's `::warning::`, not more.

```bash
grep -c "RegistryUnreachableError.of(" src/lib/service-image-registry.ts
```

Four pieces of the script's orchestration logic were extracted into
`src/lib` for #608 and #609: the registry auth+manifest fetch
(`src/lib/service-image-registry.ts`), grouping parsed pins by `image:tag`
so a repeated reference only triggers one fetch
(`src/lib/service-image-freshness.ts`), the per-group freshness loop, with
the digest fetch injected as a dependency (`src/lib/service-image-check.ts`),
and scanning `.github/workflows/*.yml` for image references to classify into
digest-pinned pins, unparseable references, and coverage gaps
(`src/lib/service-image-scan.ts`) — all four are now unit-tested
(`src/lib/service-image-registry.test.ts`,
`src/lib/service-image-freshness.test.ts`,
`src/lib/service-image-check.test.ts`,
`src/lib/service-image-scan.test.ts`), the same shape the check-*.ts
freshness/policy scripts already use for pure/testable logic — with the
registry fetch as the first case *within that script family* covering
genuine I/O rather than pure parsing; its sibling
`check-package-manager-freshness.ts` still has an untested inline fetch of
its own. The registry fetch and the workflow scan both live in their own
files rather than in `service-image-freshness.ts`, whose docblock's "no I/O"
claim stays true — network I/O (Docker Hub `fetch` calls) is why the registry
fetch has separate housing, and file I/O (scanning `.github/workflows/`) is
why the workflow scan does.

Non-blocking for the same reason the package manager pin check above is:
a registry hiccup, or a genuine upstream rebuild of `16-alpine`, is a
reason to look, not a reason to stop an unrelated PR.

### The package manager binary

Checked, not gated. `scripts/check-package-manager-freshness.ts` (`pnpm run
check-package-manager-freshness`, wired as a non-blocking step in `checks`
— `ci.yml`) reads the `packageManager` field, fetches
`registry.npmjs.org/<name>/latest`, and reports whether the pinned version
matches. It compares by **equality alone, not semver ordering**
(`src/lib/package-manager-freshness.ts`): the registry's `latest` dist-tag
is a mutable pointer a maintainer can move backward (to walk back a bad
release), and a repo can also deliberately pin ahead of it — either way,
any difference from `latest` is worth a look, and equality catches both
directions where a `pinned < latest` ordering check would only catch one.
No semver library needed for a check this narrow.

Non-blocking for the same reason the advisory audit above is: a stale pnpm
pin isn't a reason to stop a PR that didn't touch it. An unreachable
registry must not read as "stale" either — the script logs and returns
(exit 0) on a fetch failure, distinctly from the exit 1 it uses only once a
mismatch is confirmed. A present-but-unparseable pin is a third case,
distinct from both: it gets the same exit 1 as a confirmed-stale pin
(loud, since it's a real complaint) rather than the silent "nothing to
check" an absent field gets — see the mutation list below for why that
distinction is load-bearing.

Mutation-tested against the real `package.json`, each mutation restored
before the next — 2026-09-15, and again the same day once PR review turned
up three more paths worth proving:

- Pinning `pnpm@12.4.1+sha512.deadbeef` (the real registry version, a
  fabricated hash) reported fresh and exited 0. Run via `tsx` directly
  (`./node_modules/.bin/tsx scripts/check-package-manager-freshness.ts`),
  not `pnpm run` — `pnpm run` itself dispatches through corepack, which
  verifies `packageManager`'s pinned hash before the script ever starts,
  so a fabricated hash fails the *bootstrap* rather than exercising the
  check.
- Pointing the pin at a nonexistent package name 404s the registry lookup,
  exercising the same "don't report stale" path a genuine outage would:
  the script logged the skip message and exited 0.
- Pinning `"pnpm"` (no version) reported the unparseable-pin message and
  exited 1 — a real complaint, not the silent "nothing to check" a bare
  absent field gets. Without this, a future corepack field-format change
  would disable the whole check with zero signal — the same failure mode
  `checkParserCoverage` (`lockfile-policy.ts`) already guards against for
  the lockfile parser, applied here.
- The response-shape guard (`typeof version !== 'string'`) can't be
  mutation-tested against the live registry — nothing on it serves
  `/pnpm/latest` without a `version` field on request. Verified instead
  against five representative malformed shapes (`{}`, `{version: 123}`,
  `{version: ''}`, `null`, `{notversion: '1.2.3'}`): all five correctly
  route to the skip path; only a genuine `{version: '<string>'}` passes.
  Without the guard, any of those shapes would have silently set
  `latest = undefined` and produced a **false stale finding** — confirmed
  by tracing `checkPackageManagerFreshness('12.3.4', undefined)` →
  `{ fresh: false, … }` — the exact failure the "unreachable registry must
  not read as stale" design promises against.
- `err.cause`: confirmed Node's `fetch` puts the diagnostic detail there,
  not in `err.message`, for a real DNS failure
  (`getaddrinfo ENOTFOUND …` against a nonexistent host) — `err.message`
  alone is just `"fetch failed"`. The skip message now includes both.

**The pin itself: bumped to `pnpm@12.4.1`** (the version current as of
this measurement) as part of this same change, with the real
corepack-verified hash — `corepack use pnpm@12.4.1` computed it, not a
hand-typed value. `pnpm install --frozen-lockfile` against the existing,
unchanged `pnpm-lock.yaml` still passes under it, and the whole
`pnpm run verify` suite still passes. The check reports fresh from the
moment this change merges rather than shipping red — a non-blocking check
that starts out permanently red trains reviewers to stop reading it, which
is the opposite of what a non-blocking check is for.

Moved to `pnpm@12.28.0` on 2026-12-10, the registry's `latest` that day,
again with the hash `corepack use` computed. The lockfile's application
document installed unchanged under it; only the
`packageManagerDependencies` document moved.

## The website widget

The one artefact this repo ships *outward*: `public/embed/v1.js`, the
`<fair-yoga-schedule>` element (#916), which every teacher who shares their
schedule pastes into their own site. Whatever is in that file runs on pages
this project does not own, so the question this document asks of inbound
code — what could arrive that nobody chose — applies to it in reverse.

- **Built from this repo with `tsc` only.** `src/embed/schedule-widget.ts`
  imports nothing; `pnpm run build:embed` (`scripts/build-embed.mjs`)
  compiles it with the `typescript` devDependency already in the lockfile,
  under `tsconfig.embed.json`, and appends one line that defines the
  element. No bundler, no minifier, no new dependency — the `typescript`
  version that compiles the app compiles the widget.
- **No runtime dependencies.** The compiled file contains only this repo's
  code; it loads no other script, stylesheet or font.
- **Committed, and checked against its source.** The build output is
  committed so the file served is the file reviewed in the diff.
  `src/embed/build.test.ts` rebuilds it into a temp directory and fails
  when the committed bytes differ, so an edit to the source without a
  rebuild — or a hand-edit to the output — cannot merge. A `typescript`
  bump that changes the emitted code fails the same test until the file is
  rebuilt, which puts the new output in front of a reviewer.
- **No SRI, by decision.** The snippet loads
  `<script type="module" src="…/embed/v1.js">` with no `integrity`
  attribute: v1 is one auto-updating file (served with
  `Cache-Control: public, max-age=3600`), so a fix reaches every teacher's
  site within the hour without anyone re-pasting code. The cost is that
  whoever can change what fair.yoga serves can change what runs on those
  sites. A frozen per-release file with a published hash is a v1 non-goal,
  left as a possible later addition
  (`docs/superpowers/specs/2026-10-30-share-your-schedule-design.md`,
  Non-goals).

## GitHub Actions

Every remote `uses:` reference — in `.github/workflows/` and in the
composite actions under `.github/actions/` — names a full 40-character
commit SHA with the release it corresponds to as a trailing comment:

```
uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
```

A tag can be moved to point at other code, and a workflow following it
runs that code on its next run with no change here — the
`tj-actions/changed-files` compromise (March 2025) had that shape. A commit
SHA cannot be moved. Local references (`uses: ./.github/actions/…`) carry
no pin: a local action is loaded from the checked-out tree, and no checkout
step here sets `ref:`, so that tree is the workflow's own commit. A
checkout given a `ref:` would end that, and the local action would need
the same scrutiny as a remote one.

The blast radius of a moved tag is small here: every workflow grants only
`contents: read` and holds only dummy secrets, `ci.yml` triggers on
`pull_request` rather than `pull_request_target`, and
`e2e-flake-repro.yml` runs only on `workflow_dispatch`. What a moved tag
could still do is poison the caches `actions/cache` restores across runs —
a cache written by a push to main is readable from pull request branches —
or report green on a bad tree to `checks` and `test`, the required contexts
the branch ruleset relies on.

**Keeping the pins current.** Dependabot's `github-actions` entry proposes a
new SHA and rewrites the version comment together. A `/` directory scans
only `.github/workflows` and a root `action.yml`, so
`.github/dependabot.yml` lists `/.github/actions/*` as well — without it the
pins inside a composite action would never be updated, and a stale pin,
unlike a tag, never moves on its own.

**Keeping them pinned.** The repository setting "Require actions to be
pinned to a full-length commit SHA" makes GitHub refuse a run that uses an
unpinned remote action. It lives outside the repository, so no diff shows
it and a fork does not inherit it. Check it with:

```bash
gh api repos/{owner}/{repo}/actions/permissions --jq .sha_pinning_required
```

`true` is the expected answer; `false` means nothing stops a tag-pinned
`uses:` from landing, and the census below is the only thing that would
show one.

**It reaches inside the composite action, and exempts the local reference
to it.** Measured 2026-09-30 with the setting on, from a throwaway pull
request (#717) whose only change was `setup-pnpm`'s cache step moved back
to `actions/cache@v6.1.0`. Every job calling the composite action failed
at its `Run ./.github/actions/setup-pnpm` step with

```
The action actions/cache@v6.1.0 is not allowed in ivohofland/fair.yoga because all actions must be pinned to a full-length commit SHA.
```

while `docker-build`, which does not call it, passed. The refusal names the
nested action, not the `./` reference. The control: main at `2a732652`,
fully pinned, re-run with the setting on (CI run 36673384086, attempt 2)
passed every job, local references included.

**Census.** Counts remote references that are not a SHA plus version
comment; `0` is the expected answer:

```bash
grep -rnE "^[[:space:]]*(-[[:space:]]+)?uses:" .github/ | grep -v "uses: \./" \
  | grep -vcE "@[0-9a-f]{40} # v[0-9]+\.[0-9]+\.[0-9]+$"
```

The first pattern is anchored to a YAML key, bare or as a list item. An
unanchored `uses:` also matches a comment that mentions the key, and reports
it as an unpinned reference.

Measured 2026-09-30: `0` on the commit that pinned them, and `18` on its parent
(12 in `ci.yml`, 4 in `e2e-flake-repro.yml`, 2 in
`.github/actions/setup-pnpm/action.yml`) — the second run is what shows the
command can report a non-zero answer.

## Not yet in place

The controls that would keep a *compromised* version out, rather than an
unchosen one, are open work.

**#533 (a release-age cooldown) is absorbed** — `minimumReleaseAge` above is
exactly that control, so it leaves this list.

**#534 is now absorbed** — enforced by `src/lib/lockfile-policy.ts` and two
blocking `ci.yml` steps (`check-lockfile`, `pnpm audit signatures`); see
*What is enforced, and what is not* above.

**Not carried over from that work: `blockExoticSubdeps`.** pnpm 12
recognises this `pnpm-workspace.yaml` setting and it blocks a *transitive*
dependency from resolving to a git/tarball source — confirmed it does not
error against this repo's current lockfile. It was found while researching
#534 but left out of that fix: it only covers the transitive case (a direct
`github:`-sourced dependency in `package.json` still installs cleanly with it
on, confirmed by testing), so it would complement rather than replace
`src/lib/lockfile-policy.ts`'s check, and that investigation did not
construct a real transitive-exotic dependency to confirm it fails closed.
Still open work — worth a follow-up issue, not a line added on unverified
faith.

**#562 (the base image and the pnpm binary) is now absorbed** — see
*The base image and the package manager binary* above. Reviewing its own
PR found a third artefact in the same class, `postgres:16-alpine`; four of
its six locations had no Dependabot ecosystem able to cover them — see
*The database image*, above.

**#603 (GitHub Actions service-container image tracking) is now
absorbed** — see *The database image* above. Resolved with a script
rather than a Dependabot entry, since no Dependabot ecosystem reaches a
`services:` image reference (dependabot-core#5819, still open).

**#535 (commit-pinned GitHub Actions) is now absorbed** — see *GitHub
Actions* above.
