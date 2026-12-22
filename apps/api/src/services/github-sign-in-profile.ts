/**
 * GitHub sign-in profile helpers used by the GitHub provider's `getUserInfo` (auth.ts): the
 * validated `/user` and `/user/emails` shapes, request headers, and primary-email selection.
 */
import * as v from 'valibot';

export interface GitHubEmailResponse {
  email: string;
  primary: boolean;
  verified: boolean;
}

const GITHUB_API_VERSION = '2022-11-28';

export const githubUserSchema = v.object({
  // GitHub sends a number; normalised to the string stored in `accounts.account_id`.
  id: v.pipe(v.union([v.number(), v.string()]), v.transform(String)),
  login: v.optional(v.nullable(v.string())),
  name: v.optional(v.nullable(v.string())),
  email: v.optional(v.nullable(v.string())),
  avatar_url: v.optional(v.nullable(v.string())),
});

export const githubEmailSchema = v.object({
  email: v.string(),
  primary: v.boolean(),
  verified: v.boolean(),
});

export function githubApiHeaders(accessToken: string): HeadersInit {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'SAM-Auth',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
  };
}

export function normalizeEmail(email: string | null | undefined): string | null {
  if (!email) {
    return null;
  }
  const trimmed = email.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function selectPrimaryGitHubEmail(
  userEmail: string | null | undefined,
  emails: GitHubEmailResponse[] | null | undefined
): string | null {
  const normalizedUserEmail = normalizeEmail(userEmail);
  const normalizedEmails = (emails || [])
    .map((entry) => ({
      email: normalizeEmail(entry.email),
      primary: Boolean(entry.primary),
      verified: Boolean(entry.verified),
    }))
    .filter((entry): entry is { email: string; primary: boolean; verified: boolean } =>
      Boolean(entry.email)
    );

  const verifiedPrimary = normalizedEmails.find((entry) => entry.primary && entry.verified);
  if (verifiedPrimary) {
    return verifiedPrimary.email;
  }

  const primary = normalizedEmails.find((entry) => entry.primary);
  if (primary) {
    return primary.email;
  }

  return normalizedUserEmail;
}
