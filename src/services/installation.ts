// Picks which GitHub App installation an admin login should use.
//
// The installation ID that arrives on /setup/installed is just a query
// parameter, so it can't be trusted on its own: anyone could send a bogus one.
// Herald has no App private key to check it with, so an ID is only accepted
// here, at login, once the signed-in user's own token shows they can reach the
// access-gating repo through it. A user token only lists installations of
// this App and repos within the user's own access, so that proves the ID is
// genuine. No I/O of its own: the GitHub calls are passed in, for testing.

// Set by /setup/installed after a reinstall: an installation ID to try at the
// next login. Untrusted until resolveInstallation proves it.
export const PENDING_INSTALLATION_COOKIE = 'herald_pending_installation';

export interface InstallationLookups {
  // Repos the user can reach through an installation, or null if the user
  // can't see that installation (removed, bogus or not theirs).
  listRepos(installationId: number): Promise<{ full_name: string }[] | null>;
  // Installations of this App the user can access.
  listInstallations(): Promise<number[] | null>;
}

export interface ResolvedInstallation {
  installationId: number;
  repos: { full_name: string }[];
}

// Tries, in order: the ID just handed back by GitHub after an install
// (`pending`), the stored ID, then any other installation of this App the
// user can see. The first one through which the user can reach `allowedRepo`
// wins. Before an allowed repo is chosen (first login), any installation
// with repos does, but a non-pending, non-stored one only if it's the user's
// only installation. Returns null if none qualifies.
export async function resolveInstallation(
  opts: {
    pending: number | null;
    stored: number | null;
    allowedRepo: string | null;
  },
  lookups: InstallationLookups,
): Promise<ResolvedInstallation | null> {
  const target = opts.allowedRepo?.toLowerCase() ?? null;
  const tried = new Set<number>();

  const attempt = async (id: number | null) => {
    if (!id || tried.has(id)) return null;
    tried.add(id);
    const repos = await lookups.listRepos(id);
    if (!repos || repos.length === 0) return null;
    if (target && !repos.some((r) => r.full_name.toLowerCase() === target)) {
      return null;
    }
    return { installationId: id, repos };
  };

  for (const id of [opts.pending, opts.stored]) {
    const found = await attempt(id);
    if (found) return found;
  }

  // Otherwise look at the other installations the user can see. On first
  // login there's no allowed repo to match yet, so only take one if it's the
  // only candidate rather than picking arbitrarily.
  const others = (await lookups.listInstallations()) ?? [];
  if (!target && others.length !== 1) return null;
  for (const id of others) {
    const found = await attempt(id);
    if (found) return found;
  }
  return null;
}

// Parses an installation ID from a query string or cookie value.
export function parseInstallationId(value: string | undefined | null): number | null {
  if (!value || !/^\d{1,15}$/.test(value)) return null;
  const n = Number(value);
  return n > 0 ? n : null;
}
