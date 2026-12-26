const { ipcRenderer } = require('electron');

function forwardNotification(title, options = {}) {
  const payload = {
    title: String(title || options.title || ''),
    body: String(options.body || options.message || ''),
  };

  ipcRenderer.send('notification:show', payload);
}

function reportUnread(count) {
  ipcRenderer.send('badge:update', count);
}

function createNotificationStub(title, options = {}) {
  const stub = {
    close() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
    onclick: null,
    onshow: null,
    onerror: null,
    onclose: null,
    title: String(title || ''),
    body: String(options.body || ''),
    tag: options.tag || '',
    icon: options.icon || '',
    data: options.data || null,
  };

  queueMicrotask(() => {
    if (typeof stub.onshow === 'function') stub.onshow();
  });

  return stub;
}

function patchPermissionsQuery() {
  if (!navigator.permissions || globalThis.__gmessagesPermsPatched) return;
  globalThis.__gmessagesPermsPatched = true;

  const originalQuery = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (description) => {
    const name = typeof description === 'string' ? description : description?.name;
    if (name === 'notifications') {
      return Promise.resolve({ state: 'granted', onchange: null });
    }
    return originalQuery(description);
  };
}

function patchNotification() {
  if (globalThis.__gmessagesNotificationPatched) return;
  if (typeof globalThis.Notification === 'undefined') return;
  globalThis.__gmessagesNotificationPatched = true;

  const OriginalNotification = globalThis.Notification;

  function PatchedNotification(title, options = {}) {
    forwardNotification(title, options);
    return createNotificationStub(title, options);
  }

  PatchedNotification.permission = 'granted';
  PatchedNotification.requestPermission = () => Promise.resolve('granted');

  if (OriginalNotification) {
    Object.defineProperty(PatchedNotification, 'maxActions', {
      get: () => OriginalNotification.maxActions,
    });
  }

  globalThis.Notification = PatchedNotification;
}

function patchServiceWorkerNotifications() {
  if (globalThis.__gmessagesSWShowPatched) return;
  if (typeof ServiceWorkerRegistration === 'undefined') return;
  globalThis.__gmessagesSWShowPatched = true;

  ServiceWorkerRegistration.prototype.showNotification = function (title, options = {}) {
    forwardNotification(title, options);
    return Promise.resolve(createNotificationStub(title, options));
  };
}

function applyNotificationPatches() {
  patchPermissionsQuery();
  patchNotification();
  patchServiceWorkerNotifications();
}

function scheduleNotificationPatches(attempt = 0) {
  applyNotificationPatches();
  if (globalThis.__gmessagesSWShowPatched || attempt >= 40) return;
  setTimeout(() => scheduleNotificationPatches(attempt + 1), 250);
}

function detectUnreadCount() {
  const title = document.title || '';
  const parenMatch = title.match(/\((\d+)\)/);
  if (parenMatch) return parseInt(parenMatch[1], 10);

  const unreadTitleMatch = title.match(/(\d+)\s+unread/i);
  if (unreadTitleMatch) return parseInt(unreadTitleMatch[1], 10);

  const ariaUnread = document.querySelectorAll(
    '[aria-label*="unread" i], [aria-label*="Unread" i]'
  );
  if (ariaUnread.length) return ariaUnread.length;

  const badges = document.querySelectorAll(
    'mw-conversation-list-item [class*="badge"], conversation-list-item [class*="badge"], [class*="unread-count"], [class*="UnreadCount"]'
  );
  let total = 0;
  badges.forEach((el) => {
    const n = parseInt(el.textContent.trim(), 10);
    total += Number.isNaN(n) ? 1 : n;
  });
  if (total) return total;

  const indicators = document.querySelectorAll(
    'mw-unread-indicator, [data-unread="true"], .unread-indicator, [aria-label*="unread message" i]'
  );
  if (indicators.length) return indicators.length;

  return 0;
}

// This script also runs in every subframe, including third-party embeds; only
// the top-level Google Messages page should report the unread count.
const IS_MESSAGES_PAGE = window.top === window && location.hostname === 'messages.google.com';

// ---------------------------------------------------------------------------
// Media download watchdog
//
// Google's page downloads at most three media files at a time and never times
// out, so a few stalled downloads (after sleep or a network change) leave every
// later image spinning until the page reloads. Wrap fetch() for those downloads
// only: abort when no data arrives for a while, then retry.
// ---------------------------------------------------------------------------

const MEDIA_DOWNLOAD_HEADER = 'x-goog-download-metadata';
const MEDIA_STALL_MS = 20000;
const MEDIA_RETRY_DELAYS_MS = [1000, 3000, 8000];
const MEDIA_OFFLINE_WAIT_MS = 30000;
const MEDIA_SPINNER_CHECK_MS = 30000;
const MEDIA_SPINNER_STUCK_MS = 60000;
const MEDIA_SPINNER_SELECTOR =
  'mws-image-message-part [role="progressbar"], mw-video-player [role="progressbar"]';

let activeMediaDownloads = 0;

function isMediaDownload(input, init) {
  try {
    const headers = init?.headers ?? (input instanceof Request ? input.headers : null);
    return Boolean(headers) && new Headers(headers).has(MEDIA_DOWNLOAD_HEADER);
  } catch {
    return false;
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

/** One attempt, body included; rejects if no data arrives for MEDIA_STALL_MS. */
async function fetchMediaOnce(originalFetch, input, init, callerSignal) {
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  if (callerSignal?.aborted) onCallerAbort();
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  let timer = null;
  const armStallTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error(`no data for ${MEDIA_STALL_MS / 1000}s`)),
      MEDIA_STALL_MS
    );
  };

  try {
    armStallTimer();
    const source = input instanceof Request ? input.clone() : input;
    const response = await originalFetch(source, { ...init, signal: controller.signal });
    if (!response.body) return response;

    const chunks = [];
    const reader = response.body.getReader();
    for (;;) {
      armStallTimer();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return new Response(new Blob(chunks), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

function waitForMediaRetry(delay) {
  return new Promise((resolve) => {
    setTimeout(() => {
      if (navigator.onLine) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        window.removeEventListener('online', finish);
        resolve();
      };
      const timer = setTimeout(finish, MEDIA_OFFLINE_WAIT_MS);
      window.addEventListener('online', finish);
    }, delay);
  });
}

async function fetchMediaWithRetry(originalFetch, input, init) {
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : null);

  for (let attempt = 0; ; attempt += 1) {
    const canRetry = attempt < MEDIA_RETRY_DELAYS_MS.length;
    let problem;
    try {
      const response = await fetchMediaOnce(originalFetch, input, init, callerSignal);
      if (!canRetry || !isRetryableStatus(response.status)) {
        if (!response.ok) {
          console.warn(`[gMessages] media download failed: HTTP ${response.status}`);
        } else if (attempt > 0) {
          console.warn(`[gMessages] media download recovered on attempt ${attempt + 1}`);
        }
        return response;
      }
      problem = `HTTP ${response.status}`;
    } catch (err) {
      if (callerSignal?.aborted) throw err;
      problem = err?.message || String(err);
      if (!canRetry) {
        console.warn(`[gMessages] media download gave up after ${attempt + 1} attempts: ${problem}`);
        throw err;
      }
    }
    console.warn(`[gMessages] media download attempt ${attempt + 1} failed (${problem}), retrying`);
    await waitForMediaRetry(MEDIA_RETRY_DELAYS_MS[attempt]);
  }
}

function patchMediaDownloads() {
  if (!IS_MESSAGES_PAGE || globalThis.__gmessagesMediaFetchPatched) return;
  globalThis.__gmessagesMediaFetchPatched = true;

  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = function (input, init) {
    if (!isMediaDownload(input, init)) return originalFetch(input, init);
    activeMediaDownloads += 1;
    return fetchMediaWithRetry(originalFetch, input, init).finally(() => {
      activeMediaDownloads -= 1;
    });
  };

  watchStuckMediaSpinners();
}

/**
 * Logs media that keeps spinning with no download running. That is not a stall
 * we can retry: usually the phone has not uploaded the file yet.
 */
function watchStuckMediaSpinners() {
  const firstSeen = new WeakMap();
  const reported = new WeakSet();

  setInterval(() => {
    if (activeMediaDownloads > 0) return;
    for (const spinner of document.querySelectorAll(MEDIA_SPINNER_SELECTOR)) {
      if (reported.has(spinner) || !spinner.checkVisibility()) continue;
      if (!firstSeen.has(spinner)) firstSeen.set(spinner, Date.now());
      if (Date.now() - firstSeen.get(spinner) < MEDIA_SPINNER_STUCK_MS) continue;
      reported.add(spinner);
      console.warn(
        '[gMessages] media still loading with no download running; the phone may not have uploaded it'
      );
    }
  }, MEDIA_SPINNER_CHECK_MS);
}

// Must run before Google's scripts, which keep their own reference to fetch.
patchMediaDownloads();

function startUnreadWatcher() {
  if (!IS_MESSAGES_PAGE) return;
  if (globalThis.__gmessagesUnreadWatcher) return;
  globalThis.__gmessagesUnreadWatcher = true;

  let lastCount = -1;
  let timer = null;

  function publishUnread() {
    const count = detectUnreadCount();
    if (count === lastCount) return;
    lastCount = count;
    reportUnread(count);
  }

  function schedulePublish() {
    clearTimeout(timer);
    timer = setTimeout(publishUnread, 300);
  }

  const titleEl = document.querySelector('title');
  if (titleEl) {
    new MutationObserver(schedulePublish).observe(titleEl, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  new MutationObserver(schedulePublish).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-label', 'data-unread', 'class'],
  });

  setInterval(publishUnread, 15000);
  schedulePublish();
}

scheduleNotificationPatches();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    applyNotificationPatches();
    startUnreadWatcher();
  }, { once: true });
} else {
  applyNotificationPatches();
  startUnreadWatcher();
}

if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('controllerchange', applyNotificationPatches);
}

// ---------------------------------------------------------------------------
// Inline video player (experimental)
//
// Google Messages web only plays some video formats inline; others (notably
// iPhone .mov files) show up as a file card with a download button. We add a
// Play button next to those cards. Clicking it presses Google's own download
// button while a capture is armed, takes the downloaded file before it is
// saved, and plays it in a <video> element.
//
// The capture has two paths:
//   1. In-page: the download is a blob:/data: link clicked by the page. We
//      intercept the click and keep the Blob (remembered when it was created,
//      since pages often revoke the URL right after clicking).
//   2. Main process: anything that becomes a real browser download while the
//      capture is armed is saved to a temp file and sent back (see video.js).
// ---------------------------------------------------------------------------

const VIDEO_EXT = '(?:mov|mp4|m4v|3gp|webm)';
const VIDEO_FILENAME_ONLY_RE = new RegExp(`^[^\\s/\\\\]+\\.${VIDEO_EXT}$`, 'i');
const VIDEO_FILENAME_SEARCH_RE = new RegExp(`[^\\s/\\\\"']+\\.${VIDEO_EXT}\\b`, 'gi');
const DOWNLOAD_LABEL_RE = /download/i;
const CARD_ATTR = 'data-gmessages-video-card';
const UI_ATTR = 'data-gmessages-video-ui';
const CAPTURE_TIMEOUT_MS = 20000;
const CAPTURE_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_CARD_ASCENT = 8;

let inlineVideoEnabled = false;
let videoScanTimer = null;
let videoObserver = null;
const videoCapture = { active: null };
const capturedBlobs = new Map();
const videoUiCards = new WeakMap();

function endVideoCapture() {
  const current = videoCapture.active;
  if (!current) return null;
  clearTimeout(current.timer);
  videoCapture.active = null;
  capturedBlobs.clear();
  ipcRenderer.send('video:capture-disarm');
  return current;
}

function finishVideoCapture(blob) {
  const current = endVideoCapture();
  if (current) current.resolve(blob);
}

function failVideoCapture(error) {
  const current = endVideoCapture();
  if (current) current.reject(error instanceof Error ? error : new Error(String(error)));
}

function captureFromUrl(url) {
  const blob = capturedBlobs.get(url);
  if (blob) {
    finishVideoCapture(blob);
    return;
  }
  fetch(url)
    .then((res) => res.blob())
    .then(finishVideoCapture, failVideoCapture);
}

function isCapturableUrl(url) {
  return typeof url === 'string' && /^(blob|data):/i.test(url);
}

/** Returns true when the anchor's download was taken over by an armed capture. */
function interceptVideoAnchor(anchor) {
  if (!videoCapture.active) return false;
  if (!(anchor instanceof HTMLAnchorElement)) return false;
  const href = anchor.href;
  if (!isCapturableUrl(href)) return false;
  captureFromUrl(href);
  return true;
}

function patchVideoCaptureHooks() {
  if (globalThis.__gmessagesVideoHooks) return;
  globalThis.__gmessagesVideoHooks = true;

  const originalCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = function (obj) {
    const url = originalCreateObjectURL.call(URL, obj);
    if (videoCapture.active && obj instanceof Blob) capturedBlobs.set(url, obj);
    return url;
  };

  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (interceptVideoAnchor(this)) return;
    return originalAnchorClick.call(this);
  };

  const originalAnchorDispatch = HTMLAnchorElement.prototype.dispatchEvent;
  HTMLAnchorElement.prototype.dispatchEvent = function (event) {
    if (event?.type === 'click' && interceptVideoAnchor(this)) return false;
    return originalAnchorDispatch.call(this, event);
  };

  const originalOpen = window.open;
  window.open = function (url, ...rest) {
    if (videoCapture.active && isCapturableUrl(String(url))) {
      captureFromUrl(String(url));
      return null;
    }
    return originalOpen.call(this, url, ...rest);
  };

  document.addEventListener('click', (event) => {
    if (!videoCapture.active) return;
    const anchor = event.target?.closest?.('a');
    if (anchor && interceptVideoAnchor(anchor)) event.preventDefault();
  }, true);

  ipcRenderer.on('video:capture-started', () => {
    const current = videoCapture.active;
    if (!current) return;
    clearTimeout(current.timer);
    current.timer = setTimeout(
      () => failVideoCapture(new Error('timeout')),
      CAPTURE_DOWNLOAD_TIMEOUT_MS
    );
  });

  ipcRenderer.on('video:capture-data', (_event, payload) => {
    if (!payload?.data) return;
    finishVideoCapture(new Blob([payload.data], { type: payload.mimeType || '' }));
  });

  ipcRenderer.on('video:capture-failed', (_event, reason) => {
    failVideoCapture(new Error(reason || 'download failed'));
  });
}

function captureVideo(downloadControl, name) {
  if (videoCapture.active) failVideoCapture(new Error('superseded'));

  return new Promise((resolve, reject) => {
    videoCapture.active = {
      resolve,
      reject,
      timer: setTimeout(() => failVideoCapture(new Error('timeout')), CAPTURE_TIMEOUT_MS),
    };
    ipcRenderer.send('video:capture-arm', name);
    try {
      downloadControl.click();
    } catch (err) {
      failVideoCapture(err);
    }
  });
}

function videoMimeType(name, blobType) {
  if (/^video\//i.test(blobType) && !/quicktime/i.test(blobType)) return blobType;
  if (/\.webm$/i.test(name)) return 'video/webm';
  // QuickTime and MP4 share the same container structure; Chromium plays
  // H.264 (and HEVC, where the hardware decodes it) from either.
  return 'video/mp4';
}

function distinctVideoNames(el) {
  const names = new Set();
  const text = el.textContent || '';
  for (const match of text.matchAll(VIDEO_FILENAME_SEARCH_RE)) names.add(match[0]);
  return names;
}

function elementLabel(el) {
  return [
    el.getAttribute('aria-label'),
    el.getAttribute('title'),
    el.getAttribute('data-tooltip'),
    el.getAttribute('mattooltip'),
    el.textContent,
  ].filter(Boolean).join(' ');
}

function findDownloadControl(root) {
  const candidates = root.querySelectorAll('button, a, [role="button"]');
  for (const el of candidates) {
    if (el.closest(`[${UI_ATTR}]`)) continue;
    if (DOWNLOAD_LABEL_RE.test(elementLabel(el))) return el;
  }
  if (root.matches('button, a, [role="button"]') && DOWNLOAD_LABEL_RE.test(elementLabel(root))) {
    return root;
  }
  return null;
}

function findVideoCard(start) {
  let el = start;
  for (let i = 0; el && el !== document.body && i < MAX_CARD_ASCENT; i += 1) {
    if (el.closest('[contenteditable="true"], textarea, input')) return null;
    if (distinctVideoNames(el).size > 1) return null;
    const control = findDownloadControl(el);
    if (control) return { card: el, control };
    el = el.parentElement;
  }
  return null;
}

function* videoNameCandidates() {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue.trim();
    if (text.length < 5 || text.length > 260) continue;
    if (VIDEO_FILENAME_ONLY_RE.test(text) && node.parentElement) {
      yield { el: node.parentElement, name: text };
    }
  }
  for (const el of document.body.querySelectorAll('[aria-label], [title]')) {
    const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
    const match = label.match(VIDEO_FILENAME_SEARCH_RE);
    if (match) yield { el, name: match[0] };
  }
}

function setVideoStatus(ui, message) {
  const status = ui.querySelector('[data-role="status"]');
  status.textContent = message || '';
  status.style.display = message ? 'block' : 'none';
}

function buildVideoUi(card, control, name) {
  const ui = document.createElement('div');
  ui.setAttribute(UI_ATTR, '');
  ui.style.cssText = 'margin:6px 0;display:flex;flex-direction:column;align-items:flex-start;gap:6px;max-width:100%;';

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '\u25B6 Play video';
  button.title = `Play ${name} here`;
  button.style.cssText = [
    'font:inherit', 'font-size:13px', 'color:inherit', 'cursor:pointer',
    'background:rgba(128,128,128,0.18)', 'border:1px solid rgba(128,128,128,0.35)',
    'border-radius:16px', 'padding:4px 12px',
  ].join(';');

  const status = document.createElement('div');
  status.dataset.role = 'status';
  status.style.cssText = 'font-size:12px;opacity:0.8;display:none;max-width:320px;';

  ui.append(button, status);

  let objectUrl = null;
  let video = null;

  function collapse() {
    video?.remove();
    video = null;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    button.textContent = '\u25B6 Play video';
    button.disabled = false;
  }

  button.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();

    if (video) {
      collapse();
      return;
    }

    button.disabled = true;
    button.textContent = 'Loading\u2026';
    setVideoStatus(ui, '');

    try {
      const blob = await captureVideo(control, name);
      const typed = new Blob([blob], { type: videoMimeType(name, blob.type) });
      objectUrl = URL.createObjectURL(typed);

      video = document.createElement('video');
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.style.cssText = 'display:block;max-width:min(360px,100%);max-height:480px;border-radius:12px;background:#000;';
      video.addEventListener('error', () => {
        collapse();
        setVideoStatus(
          ui,
          'This video\u2019s format can\u2019t be played on this computer. Use the download button instead.'
        );
      }, { once: true });
      video.src = objectUrl;
      ui.append(video);

      button.textContent = 'Hide video';
      button.disabled = false;
    } catch (err) {
      collapse();
      setVideoStatus(ui, 'Couldn\u2019t load the video. Use the download button instead.');
      console.warn('[gMessages] inline video capture failed:', err);
    }
  });

  videoUiCards.set(ui, card);
  return ui;
}

function removeStaleVideoUi() {
  for (const ui of document.querySelectorAll(`[${UI_ATTR}]`)) {
    const card = videoUiCards.get(ui);
    if (!card || !card.isConnected) ui.remove();
  }
}

function scanForVideoCards() {
  if (!inlineVideoEnabled || !document.body) return;
  removeStaleVideoUi();

  for (const { el, name } of videoNameCandidates()) {
    if (el.closest(`[${CARD_ATTR}], [${UI_ATTR}]`)) continue;
    const found = findVideoCard(el);
    if (!found) continue;
    const { card, control } = found;
    if (card.querySelector(`[${CARD_ATTR}]`)) continue;
    card.setAttribute(CARD_ATTR, '');
    card.after(buildVideoUi(card, control, name));
  }
}

function scheduleVideoScan() {
  clearTimeout(videoScanTimer);
  videoScanTimer = setTimeout(scanForVideoCards, 500);
}

function startInlineVideo() {
  if (!document.body) return;
  patchVideoCaptureHooks();
  if (!videoObserver) {
    videoObserver = new MutationObserver((mutations) => {
      const ours = mutations.every((m) => m.target.closest?.(`[${UI_ATTR}]`));
      if (!ours) scheduleVideoScan();
    });
    videoObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  scheduleVideoScan();
}

function stopInlineVideo() {
  videoObserver?.disconnect();
  videoObserver = null;
  clearTimeout(videoScanTimer);
  for (const ui of document.querySelectorAll(`[${UI_ATTR}]`)) ui.remove();
  for (const card of document.querySelectorAll(`[${CARD_ATTR}]`)) card.removeAttribute(CARD_ATTR);
}

function setInlineVideoEnabled(enabled) {
  inlineVideoEnabled = Boolean(enabled);
  if (inlineVideoEnabled) startInlineVideo();
  else stopInlineVideo();
}

function initInlineVideo() {
  ipcRenderer.on('settings:changed', (_event, key, value) => {
    if (key === 'inlineVideoPlayer') setInlineVideoEnabled(value !== false);
  });
  ipcRenderer.invoke('settings:get', 'inlineVideoPlayer')
    .then((value) => setInlineVideoEnabled(value !== false), () => {});
}


// ---------------------------------------------------------------------------
// Inline Threads posts
//
// Under messages that link to a Threads post, insert Threads' official embed
// iframe (the same one websites get from threads.com/embed.js). The main
// process lets these frames through Google's Content-Security-Policy
// (see embeds.js).
// ---------------------------------------------------------------------------

const THREADS_POST_RE = /^https?:\/\/(?:www\.)?threads\.(?:com|net)\/(@[\w.]+)\/post\/([\w-]+)/i;
const THREADS_TEXT_RE = /https?:\/\/(?:www\.)?threads\.(?:com|net)\/@[\w.]+\/post\/[\w-]+/gi;
const THREADS_ORIGIN_RE = /^https:\/\/(?:www\.)?threads\.(?:com|net)$/i;
const THREADS_ATTR = 'data-gmessages-threads';
const THREADS_LINK_ATTR = 'data-gmessages-threads-link';
const THREADS_DEFAULT_HEIGHT = 520;
const THREADS_MAX_HEIGHT = 1600;

let inlineThreadsEnabled = false;
let threadsScanTimer = null;
let threadsObserver = null;
let threadsMessageListener = null;

/** Unwraps redirect links such as https://www.google.com/url?q=<target>. */
function unwrapLink(href) {
  try {
    const url = new URL(href);
    if (/(^|\.)google\.com$/i.test(url.hostname) && url.pathname === '/url') {
      return url.searchParams.get('q') || url.searchParams.get('url') || href;
    }
  } catch {
    // not a URL
  }
  return href;
}

function parseThreadsPost(href) {
  const match = unwrapLink(href || '').match(THREADS_POST_RE);
  if (!match) return null;
  const [, user, code] = match;
  const postUrl = `https://www.threads.com/${user}/post/${encodeURIComponent(code)}`;
  // Same embed address Threads' own embed.js builds: <permalink>/embed/[?theme=dark]
  const theme = isPageDark() ? '?theme=dark' : '';
  return { code, postUrl, embedUrl: `${postUrl}/embed/${theme}` };
}

function isPageDark() {
  const rgb = getComputedStyle(document.body).backgroundColor.match(/\d+(\.\d+)?/g);
  if (!rgb || rgb.length < 3 || (rgb.length > 3 && Number(rgb[3]) === 0)) {
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }
  const [r, g, b] = rgb.map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

function nearestBlock(el) {
  let node = el;
  for (let i = 0; node && node !== document.body && i < 6; i += 1) {
    const display = getComputedStyle(node).display;
    if (display !== 'inline' && display !== 'contents') return node;
    node = node.parentElement;
  }
  return el;
}

function buildThreadsEmbed(post) {
  const wrap = document.createElement('div');
  wrap.setAttribute(THREADS_ATTR, post.code);
  wrap.style.cssText = 'margin:6px 0;width:min(400px,100%);max-width:100%;';

  const frame = document.createElement('iframe');
  frame.src = post.embedUrl;
  frame.title = 'Threads post';
  frame.loading = 'lazy';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.setAttribute('scrolling', 'no');
  frame.setAttribute('allowtransparency', 'true');
  frame.style.cssText = [
    'display:block', 'width:100%', `height:${THREADS_DEFAULT_HEIGHT}px`,
    'border:1px solid rgba(128,128,128,0.35)', 'border-radius:12px',
    'background:transparent', 'color-scheme:normal',
  ].join(';');

  wrap.append(frame);
  return wrap;
}

function hasThreadsEmbedNear(block, code) {
  const scope = block.parentElement || block;
  return Boolean(scope.querySelector(`[${THREADS_ATTR}="${CSS.escape(code)}"]`));
}

function addThreadsEmbed(sourceEl, post) {
  if (sourceEl.closest('[contenteditable="true"], textarea, input')) return;
  const block = nearestBlock(sourceEl);
  if (hasThreadsEmbedNear(block, post.code)) return;
  block.after(buildThreadsEmbed(post));
}

function scanForThreadsLinks() {
  if (!inlineThreadsEnabled || !document.body) return;

  for (const anchor of document.body.querySelectorAll(`a[href]:not([${THREADS_LINK_ATTR}])`)) {
    const post = parseThreadsPost(anchor.href);
    if (!post) continue;
    anchor.setAttribute(THREADS_LINK_ATTR, '');
    addThreadsEmbed(anchor, post);
  }

  // Links Google left as plain text rather than an <a>.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue;
    if (!text || text.indexOf('threads.') === -1) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest(`a, [${THREADS_ATTR}], [${THREADS_LINK_ATTR}]`)) continue;
    for (const match of text.matchAll(THREADS_TEXT_RE)) {
      const post = parseThreadsPost(match[0]);
      if (post) addThreadsEmbed(parent, post);
    }
  }
}

function findHeight(data, depth = 0) {
  // Threads' embed posts its content height as a bare number.
  if (typeof data === 'number' || (typeof data === 'string' && /^\d+(\.\d+)?$/.test(data))) {
    const n = Number(data);
    return n > 0 ? n : null;
  }
  if (!data || typeof data !== 'object' || depth > 3) return null;
  for (const [key, value] of Object.entries(data)) {
    if (/height/i.test(key)) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) return n;
    }
    if (value && typeof value === 'object') {
      const nested = findHeight(value, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/** The embed reports its content height by postMessage; size the iframe to fit. */
function onThreadsMessage(event) {
  if (!THREADS_ORIGIN_RE.test(event.origin)) return;
  let data = event.data;
  if (typeof data === 'string' && /^[[{]/.test(data.trim())) {
    try {
      data = JSON.parse(data);
    } catch {
      return;
    }
  }
  const height = findHeight(data);
  if (!height) return;
  for (const frame of document.querySelectorAll(`[${THREADS_ATTR}] iframe`)) {
    if (frame.contentWindow === event.source) {
      frame.style.height = `${Math.min(Math.ceil(height), THREADS_MAX_HEIGHT)}px`;
      break;
    }
  }
}

function scheduleThreadsScan() {
  clearTimeout(threadsScanTimer);
  threadsScanTimer = setTimeout(scanForThreadsLinks, 500);
}

function startInlineThreads() {
  if (!document.body) return;
  if (!threadsMessageListener) {
    threadsMessageListener = onThreadsMessage;
    window.addEventListener('message', threadsMessageListener);
  }
  if (!threadsObserver) {
    threadsObserver = new MutationObserver((mutations) => {
      const ours = mutations.every((m) => m.target.closest?.(`[${THREADS_ATTR}]`));
      if (!ours) scheduleThreadsScan();
    });
    threadsObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  scheduleThreadsScan();
}

function stopInlineThreads() {
  threadsObserver?.disconnect();
  threadsObserver = null;
  clearTimeout(threadsScanTimer);
  if (threadsMessageListener) window.removeEventListener('message', threadsMessageListener);
  threadsMessageListener = null;
  for (const el of document.querySelectorAll(`[${THREADS_ATTR}]`)) el.remove();
  for (const el of document.querySelectorAll(`[${THREADS_LINK_ATTR}]`)) el.removeAttribute(THREADS_LINK_ATTR);
}

function setInlineThreadsEnabled(enabled) {
  inlineThreadsEnabled = Boolean(enabled);
  if (inlineThreadsEnabled) startInlineThreads();
  else stopInlineThreads();
}

function initInlineThreads() {
  ipcRenderer.on('settings:changed', (_event, key, value) => {
    if (key === 'inlineThreadsEmbeds') setInlineThreadsEnabled(value !== false);
  });
  ipcRenderer.invoke('settings:get', 'inlineThreadsEmbeds')
    .then((value) => setInlineThreadsEnabled(value !== false), () => {});
}

function initPageEnhancements() {
  initInlineVideo();
  initInlineThreads();
}

if (IS_MESSAGES_PAGE) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPageEnhancements, { once: true });
  } else {
    initPageEnhancements();
  }
}
