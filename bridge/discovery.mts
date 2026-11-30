import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Git, SessionInfo } from "./lib.mts";

type Identity = { checkout: string; common: string; repo?: string };
type Relation = "checkout" | "clone" | "repo";

function repoKey(remote: string): string | undefined {
  const scp = remote.match(/^[^/@\s]+@([^/:\s]+):(.*)$/);
  const url = remote.match(/^(https?|ssh):\/\/(?:[^/@\s]*@)?([^/:@\s]+)(?::(\d+))?\/([^?#\s]*)(?:[?#]\S*)?$/i);
  let host = (scp?.[1] ?? url?.[2])?.toLowerCase();
  let path = scp?.[2] ?? url?.[4];
  if (!host || !path || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) return undefined;
  const scheme = url?.[1]?.toLowerCase();
  const port = url?.[3] === undefined ? undefined : Number(url[3]);
  if (port !== undefined && (port < 1 || port > 65535)) return undefined;
  const githubSsh = host === "ssh.github.com" && (scp || scheme === "ssh") && (port === undefined || port === 443);
  if (githubSsh) host = "github.com";
  else if (port !== undefined && port !== (scheme === "ssh" ? 22 : scheme === "http" ? 80 : 443)) host += `:${port}`;
  path = path.replace(/\/$/, "").replace(/\.git$/, "");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(path) || path.split("/").some(part => part === "." || part === "..")) return undefined;
  return `${host}/${host === "github.com" ? path.toLowerCase() : path}`;
}

export async function discoverPeers(
  git: Git, leadCwd: string | undefined, workerCwds: string[], peers: SessionInfo[],
): Promise<Array<{ session: SessionInfo; relation: Relation; linked: boolean; repo?: string }>> {
  const cache = new Map<string, Promise<Identity | undefined>>();
  const identity = (cwd: string): Promise<Identity | undefined> => {
    if (!isAbsolute(cwd)) return Promise.resolve(undefined);
    let found = cache.get(cwd);
    if (!found) {
      found = (async () => {
        try {
          const paths = await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
          const [root, common] = paths?.split("\n") ?? [];
          if (!root || !common || !isAbsolute(root) || !isAbsolute(common)) return undefined;
          const [checkout, physicalCommon] = await Promise.all([realpath(root), realpath(common)]);
          const remote = await git(cwd, ["remote", "get-url", "origin"]);
          const repo = remote ? repoKey(remote.trim()) : undefined;
          return { checkout, common: physicalCommon, ...(repo ? { repo } : {}) };
        } catch {
          return undefined;
        }
      })();
      cache.set(cwd, found);
    }
    return found;
  };
  const anchors = await Promise.all([leadCwd, ...workerCwds].map(cwd => cwd ? identity(cwd) : undefined));
  const result: Array<{ session: SessionInfo; relation: Relation; linked: boolean; repo?: string }> = [];
  for (const session of peers) {
    const peer = session.cwd ? await identity(session.cwd) : undefined;
    if (!peer) continue;
    let best = 0;
    let linked = false;
    for (const [index, anchor] of anchors.entries()) {
      if (!anchor) continue;
      const score = peer.checkout === anchor.checkout ? 3 : peer.common === anchor.common ? 2 : peer.repo && peer.repo === anchor.repo ? 1 : 0;
      if (score > best) {
        best = score;
        linked = index !== 0;
      }
    }
    if (best) result.push({ session, relation: best === 3 ? "checkout" : best === 2 ? "clone" : "repo", linked, ...(peer.repo ? { repo: peer.repo } : {}) });
  }
  return result;
}
