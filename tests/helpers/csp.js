/** Parsers for the Content-Security-Policy header: its value and one directive's tokens. */

/** The CSP value out of the shared header snippet. */
export function cspFrom(headers) {
    return (headers.match(/add_header\s+Content-Security-Policy\s+"([^"]+)"/) || [])[1] ?? '';
}

/**
 * Whitespace-separated tokens of one directive.
 *
 * `script-src` does not match `script-src-elem`, and a token is not a
 * substring of a longer one: `https://api.open-meteo.com/wrong` does not
 * count as allowing `https://api.open-meteo.com`.
 */
export function cspTokens(csp, directive) {
    const body = (csp.match(new RegExp(`(?:^|;)\\s*${directive}\\s+([^;]*)`)) || [])[1] ?? '';
    return body.split(/\s+/).filter(Boolean);
}
