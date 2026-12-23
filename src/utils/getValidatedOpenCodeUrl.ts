/**
 * @description Validate the URL of an OpenCode server the operator named. SSRF guard for audit S7 / #34: such a value was once
 * trusted verbatim, so a misconfigured `http://169.254.169.254/` (or similar metadata endpoint) would route every adapter call
 * to that host. The scheme is http/https and the host is loopback unless `OPENCODE_ALLOW_REMOTE=1` opts in. `sourceName` names
 * where the value came from in the error.
 */
export function getValidatedOpenCodeUrl(raw: string, sourceName = 'OPENCODE_URL', env: NodeJS.ProcessEnv = process.env): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${sourceName} is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${sourceName} must use http(s); got ${parsed.protocol}`);
  }
  const host = parsed.hostname;
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (!isLoopback && env.OPENCODE_ALLOW_REMOTE !== '1') {
    throw new Error(
      `${sourceName} points at non-loopback host ${host}; set OPENCODE_ALLOW_REMOTE=1 to allow remote OpenCode servers`,
    );
  }
  return parsed.origin + parsed.pathname.replace(/\/$/, '');
}
