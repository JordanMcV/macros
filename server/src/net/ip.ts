import { isIP } from "node:net";

// Unmaps IPv4-mapped IPv6 ("::ffff:10.0.0.1"). Returns undefined for anything that is not an IP.
export function normalizeIp(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const trimmed = address.trim();
  const mapped = trimmed.toLowerCase().startsWith("::ffff:") ? trimmed.slice(7) : undefined;
  const unmapped = mapped && isIP(mapped) === 4 ? mapped : trimmed;
  return isIP(unmapped) ? unmapped : undefined;
}
