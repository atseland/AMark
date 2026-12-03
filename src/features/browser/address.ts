/** How the address bar shows an address it is not editing. */
export interface AddressParts {
  /** Shown in full strength: who the page is. */
  host: string;
  /** Path, query and fragment, muted. */
  rest: string;
}

/**
 * The parts of a web address; null for anything else (shown as it is). The scheme is left out
 * (`http:` is said in words, see `isInsecure`), and so are a user name and password, which can be
 * made to look like a host.
 */
export function addressParts(url: string): AddressParts | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const rest = `${u.pathname}${u.search}${u.hash}`;
  return { host: u.host, rest: rest === "/" ? "" : rest };
}

/** Not encrypted: what is sent and shown can be read and changed on the way. */
export const isInsecure = (url: string): boolean => /^http:\/\//i.test(url);
