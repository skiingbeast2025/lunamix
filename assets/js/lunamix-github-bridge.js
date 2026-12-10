/**
 * Lunamix GitHub Bridge
 * Offloads large assets (games/, webretro/, JSON feeds) to raw.githubusercontent.com
 * and provides a repository explorer across all public skiingbeast2025 GitHub repos.
 */
(function (global) {
  'use strict';

  const DEFAULT_OWNER = 'skiingbeast2025';
  const DEFAULT_REPO = 'lunamix';
  const DEFAULT_BRANCH = 'main';
  const REPO_CACHE_KEY = 'lunamix_gh_repos_v1';
  const REPO_CACHE_TTL_MS = 10 * 60 * 1000;

  const OFFLOADED_PREFIXES = [
    'games/',
    'webretro/',
    'games-data.json',
    'wasm-relays.json',
    'scramjet-proxies.json'
  ];

  function cleanRelativePath(path) {
    return String(path || '')
      .trim()
      .split('#')[0]
      .split('?')[0]
      .replace(/^\.\//, '')
      .replace(/^\/+/, '');
  }

  function isNeocitiesHost() {
    const host = (global.location && global.location.hostname) || '';
    return host.endsWith('.neocities.org') || host === 'neocities.org';
  }

  function isOffloadedPath(path) {
    const cleaned = cleanRelativePath(path);
    return OFFLOADED_PREFIXES.some((prefix) => cleaned === prefix || cleaned.startsWith(prefix));
  }

  function rawUrl(path, repo = DEFAULT_REPO, branch = DEFAULT_BRANCH, owner = DEFAULT_OWNER) {
    if (/^https?:\/\//i.test(path)) return path;
    const cleaned = cleanRelativePath(path);
    return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${cleaned}`;
  }

  async function fetchWithFallback(path, options = {}) {
    const {
      repo = DEFAULT_REPO,
      branch = DEFAULT_BRANCH,
      owner = DEFAULT_OWNER,
      forceRaw = isNeocitiesHost() && isOffloadedPath(path)
    } = options;

    const candidates = forceRaw
      ? [rawUrl(path, repo, branch, owner)]
      : [path, rawUrl(path, repo, branch, owner)];

    let lastError = null;
    for (const url of candidates) {
      try {
        const res = await fetch(url);
        if (!res.ok) {
          lastError = new Error(`HTTP ${res.status} for ${url}`);
          continue;
        }
        return res;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error(`Failed to fetch ${path}`);
  }

  async function fetchJsonWithFallback(path, options = {}) {
    const res = await fetchWithFallback(path, options);
    return res.json();
  }

  function resolveAssetUrl(ref, baseUrl) {
    try {
      return new URL(ref, baseUrl).href;
    } catch {
      return ref;
    }
  }

  function rewriteCssUrls(cssText, cssUrl) {
    return cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (match, quote, ref) => {
      const trimmed = ref.trim();
      if (!trimmed || /^(data:|blob:|https?:|#)/i.test(trimmed)) return match;
      return `url("${resolveAssetUrl(trimmed, cssUrl)}")`;
    });
  }

  async function inlineRawHtmlDocument(htmlText, rawDocUrl) {
    const baseDir = rawDocUrl.slice(0, rawDocUrl.lastIndexOf('/') + 1);
    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlText, 'text/html');

    // Remove existing base tags and inject our raw.githubusercontent.com base
    doc.querySelectorAll('base').forEach((b) => b.remove());
    const baseEl = doc.createElement('base');
    baseEl.href = baseDir;
    if (doc.head) {
      doc.head.insertBefore(baseEl, doc.head.firstChild);
    }

    // Inline relative stylesheets because raw.githubusercontent.com sends text/plain + nosniff
    const links = [...doc.querySelectorAll('link[rel~="stylesheet"][href]')];
    await Promise.all(
      links.map(async (link) => {
        const href = link.getAttribute('href');
        if (!href || /^(data:|blob:|https?:)/i.test(href)) return;
        const absUrl = resolveAssetUrl(href, baseDir);
        try {
          const res = await fetch(absUrl);
          if (!res.ok) return;
          const css = rewriteCssUrls(await res.text(), absUrl);
          const style = doc.createElement('style');
          style.textContent = css;
          link.replaceWith(style);
        } catch {
          // Leave original link if fetch fails
        }
      })
    );

    // Inline relative scripts because raw.githubusercontent.com sends text/plain + nosniff
    const scripts = [...doc.querySelectorAll('script[src]')];
    for (const script of scripts) {
      const src = script.getAttribute('src');
      if (!src || /^(data:|blob:|https?:)/i.test(src)) continue;
      const absUrl = resolveAssetUrl(src, baseDir);
      try {
        const res = await fetch(absUrl);
        if (!res.ok) continue;
        const code = await res.text();
        const inlineScript = doc.createElement('script');
        for (const attr of script.attributes) {
          if (attr.name !== 'src') {
            inlineScript.setAttribute(attr.name, attr.value);
          }
        }
        inlineScript.textContent = code.replace(/<\/script/gi, '<\\/script');
        script.replaceWith(inlineScript);
      } catch {
        // Leave original script if fetch fails
      }
    }

    return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
  }

  async function loadHtmlIntoIframe(iframe, pathOrUrl, options = {}) {
    if (!iframe) return;
    const {
      repo = DEFAULT_REPO,
      branch = DEFAULT_BRANCH,
      owner = DEFAULT_OWNER,
      forceRaw = isNeocitiesHost() && isOffloadedPath(pathOrUrl)
    } = options;

    if (!forceRaw && !/^https:\/\/raw\.githubusercontent\.com\//i.test(pathOrUrl)) {
      try {
        const probe = await fetch(pathOrUrl, { method: 'HEAD' });
        if (probe.ok) {
          iframe.removeAttribute('srcdoc');
          iframe.src = pathOrUrl;
          return { mode: 'local', url: pathOrUrl };
        }
      } catch {
        // Fall through to raw.githubusercontent.com
      }
    }

    const targetRawUrl = rawUrl(pathOrUrl, repo, branch, owner);
    const res = await fetch(targetRawUrl);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading ${targetRawUrl}`);
    }
    const html = await res.text();
    const inlined = await inlineRawHtmlDocument(html, targetRawUrl);
    iframe.removeAttribute('src');
    iframe.srcdoc = inlined;
    return { mode: 'raw_srcdoc', url: targetRawUrl };
  }

  async function listRepos(owner = DEFAULT_OWNER, forceRefresh = false) {
    if (!forceRefresh) {
      try {
        const cached = JSON.parse(localStorage.getItem(REPO_CACHE_KEY) || 'null');
        if (cached && cached.owner === owner && Date.now() - cached.savedAt < REPO_CACHE_TTL_MS) {
          return cached.repos;
        }
      } catch {
        // Ignore cache parse error
      }
    }

    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(owner)}/repos?per_page=100&sort=updated`);
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    const repos = await res.json();
    const slim = repos.map((r) => ({
      name: r.name,
      fullName: r.full_name,
      description: r.description || '',
      defaultBranch: r.default_branch || 'main',
      language: r.language || 'Unknown',
      sizeKb: r.size || 0,
      updatedAt: r.updated_at,
      htmlUrl: r.html_url
    }));
    try {
      localStorage.setItem(REPO_CACHE_KEY, JSON.stringify({ owner, savedAt: Date.now(), repos: slim }));
    } catch {
      // Ignore quota errors
    }
    return slim;
  }

  async function listRepoTree(repo, branch = 'main', owner = DEFAULT_OWNER) {
    const res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`
    );
    if (!res.ok) throw new Error(`GitHub Tree API HTTP ${res.status}`);
    const data = await res.json();
    return (data.tree || [])
      .filter((item) => item.type === 'blob')
      .map((item) => ({
        path: item.path,
        size: item.size || 0,
        rawUrl: rawUrl(item.path, repo, branch, owner)
      }));
  }

  // --------------------------------------------------------------------------
  // Cross-Origin Progress & Settings Sync (GitHub Pages <-> Neocities)
  // --------------------------------------------------------------------------
  const SYNC_HASH_PREFIX = '#lunamix-sync=';
  const TRUSTED_SYNC_ORIGINS = new Set([
    'https://skiingbeast2025.github.io',
    'https://skiingbeast2025.neocities.org',
    'https://skiingbeast2025.web.app',
    'https://skiingbeast2025.firebaseapp.com'
  ]);
  const SKIP_SYNC_KEYS = new Set([REPO_CACHE_KEY]);

  function toBase64Url(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(b64) {
    const normalized = String(b64).trim().replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 ? '='.repeat(4 - (normalized.length % 4)) : '';
    const binary = atob(normalized + pad);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }

  function exportSnapshot() {
    const storage = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || SKIP_SYNC_KEYS.has(key)) continue;
      storage[key] = localStorage.getItem(key);
    }
    return {
      version: 1,
      origin: global.location ? global.location.origin : '',
      exportedAt: new Date().toISOString(),
      keyCount: Object.keys(storage).length,
      storage
    };
  }

  function importSnapshot(payload) {
    const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
    const storage = data && typeof data === 'object'
      ? (data.storage && typeof data.storage === 'object' ? data.storage : data)
      : null;
    if (!storage || typeof storage !== 'object') {
      throw new Error('Invalid Lunamix progress snapshot');
    }
    let imported = 0;
    for (const [key, val] of Object.entries(storage)) {
      if (!key || SKIP_SYNC_KEYS.has(key) || val === undefined) continue;
      if (val === null) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, String(val));
      }
      imported++;
    }
    return imported;
  }

  function encodeSyncCode() {
    return toBase64Url(JSON.stringify(exportSnapshot()));
  }

  function decodeSyncCode(code) {
    const cleaned = String(code || '').trim().replace(/^#?lunamix-sync=/i, '');
    return JSON.parse(fromBase64Url(cleaned));
  }

  function buildTransferUrl(targetUrl = 'https://skiingbeast2025.neocities.org/') {
    const base = targetUrl.split('#')[0];
    return `${base}${SYNC_HASH_PREFIX}${encodeSyncCode()}`;
  }

  function applyHashSyncIfPresent() {
    try {
      const hash = (global.location && global.location.hash) || '';
      if (!hash.startsWith(SYNC_HASH_PREFIX)) return 0;
      const encoded = hash.slice(SYNC_HASH_PREFIX.length);
      if (!encoded) return 0;
      const snapshot = JSON.parse(fromBase64Url(encoded));
      const count = importSnapshot(snapshot);
      if (global.history && typeof global.history.replaceState === 'function') {
        global.history.replaceState(null, '', global.location.pathname + global.location.search);
      }
      return count;
    } catch (err) {
      console.warn('LunamixSync hash import failed:', err);
      return 0;
    }
  }

  // Run immediately before lunamix-core.js / lunamix-accounts.js read localStorage
  const autoImportedFromHash = applyHashSyncIfPresent();

  global.addEventListener('message', (event) => {
    if (!TRUSTED_SYNC_ORIGINS.has(event.origin) && event.origin !== global.location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'lunamix:request_sync' && event.source) {
      event.source.postMessage({ type: 'lunamix:snapshot', snapshot: exportSnapshot() }, event.origin);
    } else if (msg.type === 'lunamix:apply_sync' && msg.snapshot) {
      try {
        const count = importSnapshot(msg.snapshot);
        if (event.source) {
          event.source.postMessage({ type: 'lunamix:sync_ack', imported: count }, event.origin);
        }
      } catch (err) {
        console.warn('LunamixSync postMessage import failed:', err);
      }
    }
  });

  global.LunamixSync = {
    autoImportedFromHash,
    exportSnapshot,
    importSnapshot,
    encodeSyncCode,
    decodeSyncCode,
    buildTransferUrl,
    applyHashSyncIfPresent
  };

  global.LunamixGitHub = {
    DEFAULT_OWNER,
    DEFAULT_REPO,
    DEFAULT_BRANCH,
    isNeocitiesHost,
    isOffloadedPath,
    rawUrl,
    fetchWithFallback,
    fetchJsonWithFallback,
    inlineRawHtmlDocument,
    loadHtmlIntoIframe,
    listRepos,
    listRepoTree
  };
})(window);
