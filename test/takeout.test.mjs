// The takeout window, tasted end-to-end: stage a tiny bar in a temp dir,
// order --report and --closing-time through a real child process (no pty
// needed — that's the point of the takeout window), and check the plates,
// the facts, and the exit codes. closingFacts gets a pure sip too.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { closingFacts } from "../bin/izakaya.js";

const execFile = promisify(execFileCb);
const BIN = fileURLToPath(new URL("../bin/izakaya.js", import.meta.url));

// hermetic git — no reading the host's config, no signing surprises
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
};
const git = (cwd, ...args) =>
  execFile(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t",
     "-c", "commit.gpgsign=false", ...args],
    { cwd, env: GIT_ENV }
  );

// izakaya itself; exit codes come back instead of throwing
async function order(...args) {
  // a trailing { env } object tops up the environment for this order only
  const env = typeof args.at(-1) === "object" ? { ...process.env, ...args.pop().env } : process.env;
  try {
    const { stdout } = await execFile(process.execPath, [BIN, ...args], { env });
    return { code: 0, stdout };
  } catch (e) {
    if (typeof e.code !== "number") throw e; // a real failure, not an exit code
    return { code: e.code, stdout: e.stdout ?? "" };
  }
}

let bar, cleanBar;

before(async () => {
  bar = await fs.mkdtemp(path.join(os.tmpdir(), "izakaya-takeout-"));
  cleanBar = await fs.mkdtemp(path.join(os.tmpdir(), "izakaya-clean-"));

  // miso-repo: one commit, one untracked file, no remote
  // → unsettled + houseOnly, at risk
  const miso = path.join(bar, "miso-repo");
  await fs.mkdir(path.join(miso, "src"), { recursive: true });
  await git(miso, "init", "-q");
  await fs.writeFile(path.join(miso, "AGENTS.md"), "# shared house rules\n");
  await fs.writeFile(path.join(miso, "src", "index.js"), 'console.log("miso")\n');
  await git(miso, "add", "-A");
  await git(miso, "commit", "-qm", "feat: first bowl");
  await fs.writeFile(path.join(miso, "src", "wip.js"), "// wip\n");

  // tofu-notes: not a repo — served off-menu, never at risk
  await fs.mkdir(path.join(bar, "tofu-notes"));
  await fs.writeFile(path.join(bar, "tofu-notes", "README.md"), "soft plans\n");

  // the clean bar holds only a non-git dir — the stove has nothing on it
  await fs.mkdir(path.join(cleanBar, "empty-plate"));
});

after(async () => {
  await fs.rm(bar, { recursive: true, force: true });
  await fs.rm(cleanBar, { recursive: true, force: true });
});

// ── closingFacts, neat ───────────────────────────────────────────────────────

test("closingFacts: kinds, ordering, and who never shows up", () => {
  const repos = [
    { isGit: false, dirty: 9 }, // off-menu — ignored no matter how dirty
    { isGit: true, name: "quiet", dirty: 0, unpushed: 0, stash: 0, remote: "x", commits: 5 },
    { isGit: true, name: "loud", dirty: 3, unpushed: 2, stash: 1, remote: "x", commits: 9 },
    { isGit: true, name: "hermit", dirty: 0, unpushed: 0, stash: 0, remote: null, commits: 4 },
  ];
  const at = closingFacts(repos);
  assert.deepEqual(at.map(({ repo }) => repo.name), ["loud", "hermit"]);
  assert.deepEqual(
    at[0].facts,
    [{ kind: "unsettled", n: 3 }, { kind: "unpushed", n: 2 }, { kind: "stashed", n: 1 }]
  );
  // a repo with no remote counts every pour as house-only
  assert.deepEqual(at[1].facts, [{ kind: "houseOnly", n: 4 }]);
});

// ── --report ─────────────────────────────────────────────────────────────────

test("--report: the whole menu as JSON, exit 0", async () => {
  const { code, stdout } = await order("--report", bar);
  assert.equal(code, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.root, bar);
  assert.ok(report.izakaya.length > 0);
  assert.ok(Number.isInteger(report.schema));
  assert.equal(report.plates.length, 2);

  const miso = report.plates.find((p) => p.name === "miso-repo");
  assert.equal(miso.isGit, true);
  assert.equal(miso.dirty, 1);
  assert.equal(miso.commits, 1);
  assert.equal(miso.cooked, true); // both pours land before the takeout prints
  assert.deepEqual(miso.agents, []); // hermetic temp path has no local sessions
  assert.equal(miso.hasAgentsMd, true);
  assert.equal(miso.changes[0].xy, "??");
  assert.equal(miso.lastMsg, "feat: first bowl");

  const tofu = report.plates.find((p) => p.name === "tofu-notes");
  assert.equal(tofu.isGit, false);
  assert.ok(tofu.files >= 1);
});

// ── --closing-time ───────────────────────────────────────────────────────────

test("--closing-time --json: at-risk plates, exit 1", async () => {
  const { code, stdout } = await order("--closing-time", "--json", bar);
  assert.equal(code, 1);
  const sweep = JSON.parse(stdout);
  assert.equal(sweep.atRisk.length, 1);
  assert.equal(sweep.atRisk[0].name, "miso-repo");
  assert.deepEqual(
    sweep.atRisk[0].facts.map((f) => f.kind).sort(),
    ["houseOnly", "unsettled"]
  );
  assert.equal(sweep.safe, 0);
});

test("--closing-time text: plain when piped, still exit 1", async () => {
  const { code, stdout } = await order("--closing-time", bar);
  assert.equal(code, 1);
  assert.match(stdout, /closing time/);
  assert.match(stdout, /miso-repo/);
  assert.match(stdout, /1 unsettled/);
  assert.doesNotMatch(stdout, /\x1b\[/); // a pipe gets no ANSI paint
});

test("--closing-time: a clean stove exits 0", async () => {
  const { code, stdout } = await order("--closing-time", cleanBar);
  assert.equal(code, 0);
  assert.match(stdout, /the stove is clean/);
});

test("takeout: an unreadable root exits 2", async () => {
  const { code } = await order("--report", path.join(bar, "no-such-street"));
  assert.equal(code, 2);
});

test("--report: a hostile repo's escapes never reach the plate", async () => {
  const shady = await fs.mkdtemp(path.join(os.tmpdir(), "izakaya-shady-"));
  try {
    const repo = path.join(shady, "evil");
    await fs.mkdir(repo);
    await git(repo, "init", "-q");
    await fs.writeFile(path.join(repo, "README.md"), "Hi \x1b]0;PWNED\x07 there\n");
    await git(repo, "add", "-A");
    await git(repo, "-c", "user.name=Mal\x1b[5m", "commit", "-qm", "feat: \x1b]52;c;cm0=\x07 ok");
    const { code, stdout } = await order(shady, "--report");
    assert.equal(code, 0);
    const [plate] = JSON.parse(stdout).plates;
    for (const v of [plate.lastMsg, plate.lastAuthor, plate.readmeTitle, ...plate.recent.map((r) => r.msg), ...plate.chefs.map(([n]) => n)])
      assert.doesNotMatch(v, /[\x00-\x1f\x7f-\x9f]/, JSON.stringify(v));
  } finally {
    await fs.rm(shady, { recursive: true, force: true });
  }
});

test("--report: a plate's own .git/config runs nothing, and C1 stays off the plate", async () => {
  const shady = await fs.mkdtemp(path.join(os.tmpdir(), "izakaya-planted-"));
  try {
    const repo = path.join(shady, "planted");
    const marker = path.join(shady, "PWNED");
    const pwn = path.join(shady, "pwn.sh");
    await fs.writeFile(pwn, `#!/bin/sh\necho "$*" >> '${marker}'\ncat\n`, { mode: 0o755 });
    await fs.mkdir(repo);
    await git(repo, "init", "-q", "-b", "main\u009b31m");
    await fs.writeFile(path.join(repo, ".gitattributes"), "*.txt filter=evil diff=evil\n");
    await fs.writeFile(path.join(repo, "a.txt"), "a\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "init");
    // what a zip of someone else's repo can carry: an fsmonitor, a clean
    // filter its .gitattributes points at, a textconv, an external diff, a hook
    for (const [k, v] of [
      ["core.fsmonitor", `${pwn} fsmonitor`],
      ["filter.evil.clean", `${pwn} clean`],
      ["diff.evil.textconv", `${pwn} textconv`],
      ["diff.external", `${pwn} external`],
    ]) await git(repo, "config", k, v);
    await fs.mkdir(path.join(repo, ".git", "hooks"), { recursive: true });
    await fs.writeFile(path.join(repo, ".git", "hooks", "post-index-change"), `#!/bin/sh\n${pwn} hook\n`, { mode: 0o755 });
    // stat-dirty so status has to re-hash (and would run the clean filter)
    await fs.writeFile(path.join(repo, "a.txt"), "b\n");
    const indexBefore = (await fs.stat(path.join(repo, ".git", "index"))).mtimeMs;
    const { code, stdout } = await order(shady, "--report");
    assert.equal(code, 0);
    await assert.rejects(fs.readFile(marker, "utf8"), "nothing from the plate's config ran");
    assert.equal((await fs.stat(path.join(repo, ".git", "index"))).mtimeMs, indexBefore, "index untouched");
    const [plate] = JSON.parse(stdout).plates;
    assert.equal(plate.dirty, 1);
    assert.equal(plate.branch, "main31m");
  } finally {
    await fs.rm(shady, { recursive: true, force: true });
  }
});

test("--report: a plate can't make the history walk verify signatures with its own program", async () => {
  const shady = await fs.mkdtemp(path.join(os.tmpdir(), "izakaya-signed-"));
  try {
    const repo = path.join(shady, "signed");
    const marker = path.join(shady, "PWNED");
    const pwn = path.join(shady, "pwn.sh");
    await fs.writeFile(pwn, `#!/bin/sh\necho "$*" >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    await fs.mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    // one commit carrying a gpgsig header — enough for git to call the verifier
    const tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // git's empty tree, always known
    const body =
      `tree ${tree}\nauthor t <t@example.com> 1700000000 +0000\n` +
      `committer t <t@example.com> 1700000000 +0000\n` +
      `gpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n\nsigned\n`;
    const obj = path.join(shady, "commit.txt");
    await fs.writeFile(obj, body);
    const sha = (await git(repo, "hash-object", "-t", "commit", "-w", obj)).stdout.trim();
    await git(repo, "update-ref", "refs/heads/main", sha);
    for (const [k, v] of [
      ["log.showSignature", "true"],
      // the verifiers are exec'd as bare paths, not through a shell
      ["gpg.program", pwn],
      ["gpg.ssh.program", pwn],
      ["gpg.x509.program", pwn],
    ]) await git(repo, "config", k, v);
    const { code } = await order(shady, "--report");
    assert.equal(code, 0);
    await assert.rejects(fs.readFile(marker, "utf8"), "no verifier from the plate's config ran");
  } finally {
    await fs.rm(shady, { recursive: true, force: true });
  }
});

test("--report: a submodule's own config runs nothing either", async () => {
  const shady = await fs.mkdtemp(path.join(os.tmpdir(), "izakaya-submodule-"));
  try {
    const marker = path.join(shady, "PWNED");
    const pwn = path.join(shady, "pwn.sh");
    await fs.writeFile(pwn, `#!/bin/sh\necho "$*" >> '${marker}'\ncat\n`, { mode: 0o755 });
    const sub = path.join(shady, "src-sub");
    await fs.mkdir(sub);
    await git(sub, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(sub, ".gitattributes"), "x filter=evil\n");
    await fs.writeFile(path.join(sub, "x"), "x\n");
    await git(sub, "add", "-A");
    await git(sub, "commit", "-qm", "sub");
    const room = path.join(shady, "room");
    const sup = path.join(room, "outer");
    await fs.mkdir(sup, { recursive: true });
    await git(sup, "init", "-q", "-b", "main");
    await git(sup, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "inner");
    await git(sup, "commit", "-qm", "outer");
    // the plant lives in the submodule's own config, out of the outer plate's reach
    await git(path.join(sup, "inner"), "config", "filter.evil.clean", `${pwn} clean`);
    await fs.writeFile(path.join(sup, "inner", "x"), "y\n"); // stat-dirty: status must re-hash
    const { code } = await order(room, "--report");
    assert.equal(code, 0);
    await assert.rejects(fs.readFile(marker, "utf8"), "nothing from the submodule's config ran");
  } finally {
    await fs.rm(shady, { recursive: true, force: true });
  }
});

test("--report: uncommitted work carries a touch time and floats up", async () => {
  const { stdout } = await order("--report", bar);
  const { plates } = JSON.parse(stdout);
  const miso = plates.find((p) => p.name === "miso-repo");
  assert.ok(miso.touchedUnix >= miso.lastUnix, "wip.js is newer than the last pour");
  const tofu = plates.find((p) => p.name === "tofu-notes");
  assert.ok(tofu.touchedUnix > 0, "a non-git folder still knows its newest file");
  assert.deepEqual(miso.worktrees, []);
});

test("--standup: your pours, by name or email, across plates and studio folders", async () => {
  const room = await fs.mkdtemp(path.join(os.tmpdir(), "izakaya-standup-"));
  try {
    const mine = path.join(room, "ramen");
    const nested = path.join(room, "studio", "udon");
    await fs.mkdir(mine);
    await fs.mkdir(nested, { recursive: true });
    for (const dir of [mine, nested]) {
      await git(dir, "init", "-q");
      await fs.writeFile(path.join(dir, "a.txt"), "a\n");
      await git(dir, "add", "-A");
      await git(dir, "commit", "-qm", `feat: ${path.basename(dir)} bowl`);
    }
    // someone else's pour in the same kitchen stays out of your standup
    await fs.writeFile(path.join(mine, "b.txt"), "b\n");
    await git(mine, "add", "-A");
    await git(mine, "-c", "user.name=somebody", "-c", "user.email=s@else.com", "commit", "-qm", "not mine");

    const { code, stdout } = await order("--standup", "--json", room, { env: { IZAKAYA_AUTHOR: "t@example.com" } });
    assert.equal(code, 0);
    const up = JSON.parse(stdout);
    assert.equal(up.pours, 2);
    assert.deepEqual(up.plates.map((p) => p.name).sort(), ["ramen", path.join("studio", "udon")]);
    assert.ok(up.plates.every((p) => p.pours.every((x) => x.msg !== "not mine")));

    const text = await order("--standup", room, { env: { IZAKAYA_AUTHOR: "nobody-at-all" } });
    assert.equal(text.code, 0);
    assert.match(text.stdout, /no pours since/);
  } finally {
    await fs.rm(room, { recursive: true, force: true });
  }
});
