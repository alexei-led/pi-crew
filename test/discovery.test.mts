import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverPeers } from "../bridge/discovery.mts";
import type { Git } from "../bridge/lib.mts";

test("discovers physical checkouts, worktrees and exact remote identities without broadening unknowns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-discovery-"));
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const init = (name: string, remote?: string) => {
    const cwd = join(dir, name);
    mkdirSync(cwd);
    run(cwd, "init", "-q");
    if (remote) run(cwd, "remote", "add", "origin", remote);
    return cwd;
  };
  try {
    const lead = init("lead", "https://user:secret@github.com/owner/repo.git");
    run(lead, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
    const worktree = join(dir, "worktree");
    run(lead, "worktree", "add", "-q", "-b", "worker", worktree);
    const clone = init("clone", "ssh://git@ssh.github.com:443/Owner/Repo.git");
    const otherPort = init("other-port", "https://github.com:444/owner/repo.git");
    const fork = init("fork", "https://github.com/other/repo.git");
    const host = init("host", "https://example.com/owner/repo.git");
    const unrelated = init("unrelated", "https://example.com/team/other.git");
    const workerPeer = init("worker-peer", "ssh://git@example.com/team/other.git");
    const nongit = join(dir, "nongit");
    mkdirSync(nongit);
    const alias = join(dir, "alias");
    symlinkSync(lead, alias);
    const calls = new Map<string, number>();
    const git: Git = async (cwd, args) => {
      calls.set(cwd, (calls.get(cwd) ?? 0) + 1);
      try { return run(cwd, ...args); } catch { return undefined; }
    };
    const peers = [lead, alias, worktree, clone, fork, host, workerPeer, nongit, nongit, otherPort, '.'].map((cwd, i) => ({ id: String(i), cwd }));
    peers.push({ id: "missing", cwd: "" });
    const found = await discoverPeers(git, lead, [worktree, unrelated], peers);
    assert.deepEqual(found.map(({ session, relation, linked, repo }) => [session.id, relation, linked, repo]), [
      ["0", "checkout", false, "github.com/owner/repo"],
      ["1", "checkout", false, "github.com/owner/repo"],
      ["2", "checkout", true, "github.com/owner/repo"],
      ["3", "repo", false, "github.com/owner/repo"],
      ["6", "repo", true, "example.com/team/other"],
    ]);
    assert.equal(calls.get(nongit), 1);
    assert.equal(calls.get(lead), 2);
    assert.equal((await discoverPeers(git, lead, [], [{ id: "wt", cwd: worktree }]))[0]?.relation, "clone");
    assert.deepEqual(await discoverPeers(git, undefined, [], peers), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid remote identities never match", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-discovery-"));
  try {
    const paths = ["a", "b"].map(name => { const p = join(dir, name); mkdirSync(p); return p; });
    for (const remote of ["/local/repo", "https://example.com/owner/repo/extra", "https://example.com/../repo", "https://example.com/repo"]) {
      const git: Git = async (cwd, args) => args[0] === "rev-parse" ? `${cwd}\n${cwd}` : remote;
      assert.deepEqual(await discoverPeers(git, paths[0], [], [{ id: "p", cwd: paths[1] }]), []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
