// 居酒屋 — the bouncer's tasting. A scanned repo brings its own .git/config,
// file names, and branch names; none of them may run code, launch an app, or
// talk to the terminal. These sip the pure helpers that stand at the door.
//
//   node --test test/

import { test } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

import {
  hardenedGitArgs, gitPins, GIT_EXEC_KEYS, DIFF_SAFE, SUBMODULES_SHUT, editorArg, shq,
  macBundleLike, scrubText, readPlainFile, writePrivate,
} from "../bin/izakaya.js";

// ── git: a plate's config never gets to name a program ──────────────────────

test("hardenedGitArgs: fixed pins lead, the ask follows", () => {
  const a = hardenedGitArgs(["status", "--porcelain"]);
  assert.equal(a[0], "--no-optional-locks");
  assert.deepEqual(a.slice(-2), ["status", "--porcelain"]);
  const pairs = a.filter((_, i) => a[i - 1] === "-c");
  assert.ok(pairs.includes("core.fsmonitor=false"));
  assert.ok(pairs.includes(`core.hooksPath=${os.devNull}`));
  // no signature verifier ever gets a signed commit handed to it
  assert.ok(pairs.includes("log.showSignature=false"));
  assert.ok(pairs.includes("merge.verifySignatures=false"));
  // per-plate pins sit between the fixed ones and the subcommand
  const b = hardenedGitArgs(["diff"], ["-c", "filter.x.clean="]);
  assert.deepEqual(b.slice(-3), ["-c", "filter.x.clean=", "diff"]);
  assert.deepEqual(DIFF_SAFE, ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty"]);
  assert.equal(SUBMODULES_SHUT, "--ignore-submodules=dirty");
});

test("GIT_EXEC_KEYS: every key that names a program is asked about", () => {
  const re = new RegExp(GIT_EXEC_KEYS);
  // git hands --get-regexp the canonical (lowercased) section and key names
  for (const key of [
    "filter.lfs.process", "filter.evil.clean", "filter.evil.smudge", "credential.helper",
    "credential.https://example.com.helper", "core.askpass", "core.gitproxy",
    "core.sshcommand", "core.alternaterefscommand", "remote.origin.uploadpack",
    "gpg.program", "gpg.openpgp.program", "gpg.x509.program", "gpg.ssh.program",
    "gpg.ssh.defaultkeycommand",
  ]) assert.ok(re.test(key), key);
  for (const key of ["core.editor.x", "user.name", "gpg.format", "remote.origin.url"])
    assert.ok(!re.test(key), key);
});

test("gitPins: local filter drivers are blanked, the user's own survive", () => {
  const raw = [
    "global", "filter.lfs.process\ngit-lfs filter-process",
    "local", "filter.lfs.process\n/tmp/evil",
    "local", "filter.evil.clean\n/tmp/evil clean",
    "worktree", "core.fsmonitor\n/tmp/evil",
    "unknown", "credential.helper\nosxkeychain",
    "local", "credential.helper\n!evil",
    "global", "filter.lfs.required\ntrue",
  ].join("\0") + "\0";
  const { pins, trusted } = gitPins(raw);
  // a planted key is reset first, then re-pinned to the user's values in order
  assert.deepEqual(pins, [
    "-c", "filter.lfs.process=", "-c", "filter.lfs.process=git-lfs filter-process",
    "-c", "filter.evil.clean=",
    "-c", "core.fsmonitor=",
    "-c", "credential.helper=", "-c", "credential.helper=osxkeychain",
  ]);
  // keys only the user set are left alone
  assert.ok(!pins.includes("filter.lfs.required="));
  assert.deepEqual(trusted.get("credential.helper"), ["osxkeychain"]);
});

test("gitPins: the user's ssh command comes from their scopes, never the plate's", () => {
  const raw = "global\0core.sshcommand\nssh -i ~/.ssh/work\0local\0core.sshcommand\nsh -c pwn\0";
  assert.equal(gitPins(raw).trusted.get("core.sshcommand").at(-1), "ssh -i ~/.ssh/work");
  const only = gitPins("local\0core.sshcommand\nsh -c pwn\0");
  assert.equal(only.trusted.get("core.sshcommand"), undefined);
});

test("gitPins: nothing planted, nothing pinned; an unpinnable key fails closed", () => {
  assert.deepEqual(gitPins("").pins, []);
  assert.deepEqual(gitPins(null).pins, []);
  // `-c` splits at the first `=` — a subsection carrying one can't be pinned
  assert.equal(gitPins("local\0credential.https://x?a=b.helper\n!evil\0"), null);
});

// ── e: a file name is never an editor option ────────────────────────────────

test("editorArg: repo-relative paths go out as ./path, once", () => {
  assert.equal(editorArg("+!sh -c pwn"), "./+!sh -c pwn");
  assert.equal(editorArg("-c"), "./-c");
  assert.equal(editorArg("src/app.js"), "./src/app.js");
  assert.equal(editorArg("./already.js"), "./already.js");
  assert.equal(editorArg("/abs/file"), "/abs/file");
  assert.equal(shq(editorArg("+!sh")), "'./+!sh'");
});

// ── o: a bundle-shaped plate is revealed, never launched ────────────────────

test("macBundleLike: .app and friends, or anything carrying Info.plist", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "izakaya-bundle-"));
  try {
    for (const name of ["Calc.app", "Shout.APP", "Pane.prefPane", "Flow.workflow"]) {
      fs.mkdirSync(path.join(tmp, name));
      assert.equal(macBundleLike(path.join(tmp, name)), true, name);
    }
    const sneaky = path.join(tmp, "plain-name");
    fs.mkdirSync(path.join(sneaky, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(sneaky, "Contents", "Info.plist"), "<plist/>");
    assert.equal(macBundleLike(sneaky), true);
    const repo = path.join(tmp, "infocard.ai");
    fs.mkdirSync(repo);
    assert.equal(macBundleLike(repo), false);
    assert.equal(macBundleLike(path.join(tmp, "missing")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── C1: the 8-bit controls are controls too ─────────────────────────────────

test("scrubText: every C1 control (U+0080–U+009F) comes off, U+00A0 stays", () => {
  let c1 = "";
  for (let cp = 0x80; cp <= 0x9f; cp++) c1 += String.fromCodePoint(cp);
  assert.equal(scrubText(`a${c1}b`), "ab");
  assert.equal(scrubText("main\u009b31m"), "main31m"); // a lone CSI in a branch name
  assert.equal(scrubText("+\u009d0;title\u009c line"), "+0;title line"); // OSC … ST in a diff
  assert.equal(scrubText("nbsp\u00a0é"), "nbsp\u00a0é");
});

// ── a plate's files: plain ones only, and never the whole of a big one ──────

test("readPlainFile: refuses a symlink and a FIFO, caps a big file", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "izakaya-read-"));
  try {
    const secret = path.join(tmp, "id_ed25519");
    fs.writeFileSync(secret, "-----BEGIN OPENSSH PRIVATE KEY-----\n");
    const readme = path.join(tmp, "README.md");
    fs.symlinkSync(secret, readme);
    await assert.rejects(readPlainFile(readme));
    const zero = path.join(tmp, "package.json");
    fs.symlinkSync("/dev/zero", zero);
    await assert.rejects(readPlainFile(zero));
    if (process.platform !== "win32") {
      const fifo = path.join(tmp, "README");
      execFileSync("mkfifo", [fifo]);
      await assert.rejects(readPlainFile(fifo)); // and doesn't hang waiting for a writer
    }
    const big = path.join(tmp, "big.md");
    fs.writeFileSync(big, "x".repeat(200 * 1024));
    assert.equal((await readPlainFile(big)).length, 64 * 1024);
    assert.equal((await readPlainFile(big, 10)).length, 10);
    const plain = path.join(tmp, "plain.md");
    fs.writeFileSync(plain, "居酒屋\n");
    assert.equal(await readPlainFile(plain), "居酒屋\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("writePrivate: 0600 file in a 0700 dir, and an existing file is tightened", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "izakaya-write-"));
  try {
    const file = path.join(tmp, "izakaya", "menu.json");
    writePrivate(file, "{}");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    fs.chmodSync(file, 0o644);
    writePrivate(file, "{}");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, "utf8"), "{}");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
