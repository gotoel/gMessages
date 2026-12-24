/**
 * Support for inline Threads post embeds in the Google Messages page.
 *
 * The page script (page-main.cjs) inserts Threads' official embed iframe under
 * messages that link to a Threads post. If Google's Content-Security-Policy
 * restricts which frames the page may load, add the Threads hosts to it (and
 * nothing else) so those iframes are allowed.
 */

export const THREADS_FRAME_HOSTS = ['https://www.threads.com', 'https://www.threads.net'];

const MESSAGES_URLS = ['https://messages.google.com/*'];

function parsePolicy(policy) {
  return policy
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [name, ...sources] = part.split(/\s+/);
      return { name: name.toLowerCase(), sources };
    });
}

function serializePolicy(directives) {
  return directives.map(({ name, sources }) => [name, ...sources].join(' ')).join('; ');
}

function withHosts(sources, hosts) {
  const kept = sources.filter((s) => s !== "'none'");
  for (const host of hosts) {
    if (!kept.includes(host)) kept.push(host);
  }
  return kept;
}

/**
 * Returns the policy with `hosts` allowed as frame sources. Frames fall back
 * frame-src -> child-src -> default-src, so the new frame-src copies whichever
 * of those applies before adding the hosts. A policy that does not restrict
 * frames is returned unchanged.
 */
export function allowFrameHosts(policy, hosts = THREADS_FRAME_HOSTS) {
  const directives = parsePolicy(policy);
  const find = (name) => directives.find((d) => d.name === name);

  const frameSrc = find('frame-src');
  if (frameSrc) {
    frameSrc.sources = withHosts(frameSrc.sources, hosts);
    return serializePolicy(directives);
  }

  const fallback = find('child-src') || find('default-src');
  if (!fallback) return policy;

  directives.push({ name: 'frame-src', sources: withHosts(fallback.sources, hosts) });
  return serializePolicy(directives);
}

export function configureEmbeds(ses) {
  ses.webRequest.onHeadersReceived({ urls: MESSAGES_URLS }, (details, callback) => {
    const headers = details.responseHeaders;
    if (!headers || (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame')) {
      callback({});
      return;
    }

    let changed = false;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== 'content-security-policy') continue;
      headers[key] = headers[key].map((policy) => {
        const updated = allowFrameHosts(policy);
        if (updated !== policy) changed = true;
        return updated;
      });
    }

    callback(changed ? { responseHeaders: headers } : {});
  });
}
