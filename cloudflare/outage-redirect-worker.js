// Cloudflare Worker: outage redirect for every proxied isaacmason.co.nz app.
// Routed on the whole zone. When Nginx Proxy Manager can't reach an app
// (502/503/504) or Cloudflare can't reach the server at all (52x/530),
// full page loads are sent to the status page's "down" interstitial
// (down.html), which names the app and redirects to the status overview
// after 10 seconds. API calls, fetches and form posts are never redirected,
// so scripts see a real error status instead of an HTML page.
//
// The status page itself is skipped so a GitHub Pages hiccup can't loop.
// Plain 500s pass through untouched: those are app bugs, not outages.
// Route setting: "Request limit failure mode" = Fail open.

const STATUS_HOST = 'status.isaacmason.co.nz';
const DOWN_URL = `https://${STATUS_HOST}/down`;
// NPM upstream down (502/503/504) + Cloudflare origin errors (52x, 530)
const DOWN = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

function downRedirect(url) {
  const target = new URL(DOWN_URL);
  target.searchParams.set('host', url.hostname);
  target.searchParams.set('from', url.href);
  return Response.redirect(target.href, 302);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname === STATUS_HOST) return fetch(request); // never loop

    const isPage =
      request.method === 'GET' &&
      (request.headers.get('Accept') || '').includes('text/html');

    try {
      const response = await fetch(request);
      if (isPage && DOWN.has(response.status)) return downRedirect(url);
      return response;
    } catch (err) {
      return isPage
        ? downRedirect(url)
        : new Response('Service unavailable', { status: 503 });
    }
  },
};
