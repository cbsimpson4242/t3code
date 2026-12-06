import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import Constants from "expo-constants";

// A DNS name with at least one dot, so `*.com` cannot trust a whole top-level domain.
const TRUSTED_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Hosts a release build lets a pairing link pair with, from `T3CODE_TRUSTED_PAIRING_HOSTS`
 * (app config `extra.trustedPairingHosts`). An entry is an exact hostname, or `*.example.net` for
 * any host under that domain. Anything else is dropped, so a typo trusts nothing.
 */
export function parseTrustedPairingHosts(value: unknown): ReadonlyArray<string> {
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  return entries.flatMap((entry) => {
    if (typeof entry !== "string") return [];
    const normalized = entry.trim().toLowerCase().replace(/\.$/, "");
    const wildcard = normalized.startsWith("*.");
    const hostname = wildcard ? normalized.slice(2) : normalized;
    if (!TRUSTED_HOST_PATTERN.test(hostname)) return [];
    return [wildcard ? `*.${hostname}` : hostname];
  });
}

export function trustedPairingHosts(): ReadonlyArray<string> {
  return parseTrustedPairingHosts(
    (Constants.expoConfig?.extra as { readonly trustedPairingHosts?: unknown } | undefined)
      ?.trustedPairingHosts,
  );
}

function isTrustedHostname(hostname: string, trusted: ReadonlyArray<string>): boolean {
  return trusted.some((entry) =>
    // `*.example.net` covers `a.example.net`, but neither `example.net` nor `badexample.net`.
    entry.startsWith("*.") ? hostname.endsWith(entry.slice(1)) : hostname === entry,
  );
}

/**
 * The `host[:port]` a pairing link would pair with, when this build trusts that host, else null.
 * It checks the server the link's token would actually go to (the `host` of a hosted pairing link
 * included), and only over HTTPS, so a link cannot hand the token to anyone else.
 */
export function trustedPairingLinkHost(
  pairingUrl: string,
  trusted: ReadonlyArray<string> = trustedPairingHosts(),
): string | null {
  if (trusted.length === 0 || pairingUrl.trim().length === 0) return null;
  let target: URL;
  try {
    target = new URL(resolveRemotePairingTarget({ pairingUrl }).httpBaseUrl);
  } catch {
    return null;
  }
  if (target.protocol !== "https:" || target.username !== "" || target.password !== "") {
    return null;
  }
  const hostname = target.hostname.toLowerCase().replace(/\.$/, "");
  return isTrustedHostname(hostname, trusted) ? target.host : null;
}
