import { acquireResource } from './host-resources.js';

// Hints called during a synchronous render are collected by that render.
// Between stream retries, no render owns the hint API.
/** @type {Map<string, any> | null} */
let collecting = null;

export function withResources(resources, render) {
  const previous = collecting;
  collecting = resources;
  try {
    return render();
  } finally {
    collecting = previous;
  }
}

function normalizeCrossOrigin(value) {
  return value === 'use-credentials' ? value : typeof value === 'string' ? '' : undefined;
}

export function collectResource(key, tag, props) {
  if (collecting === null) return false;
  if (!collecting.has(key)) collecting.set(key, { tag, props });
  return true;
}

function hint(key, tag, props) {
  if (collectResource(key, tag, props)) return;
  if (typeof document === 'undefined' || document.head === null) return;
  acquireResource(document, key, tag, props, () => {
    const element = document.createElement(tag);
    for (const name in props) {
      const value = props[name];
      if (value != null) element.setAttribute(name, value === true ? '' : String(value));
    }
    return element;
  });
}

export function prefetchDNS(href) {
  if (typeof href === 'string' && href) hint('dns:' + href, 'link', { rel: 'dns-prefetch', href });
}

export function preconnect(href, options) {
  if (typeof href !== 'string' || !href) return;
  const origin = normalizeCrossOrigin(options?.crossOrigin);
  hint(JSON.stringify(['connect', href, origin]), 'link', { rel: 'preconnect', href, crossOrigin: origin });
}

export function imagePreload(props) {
  const { src, srcSet, sizes, crossOrigin, fetchPriority, referrerPolicy, loading } = props;
  if (loading === 'lazy' || fetchPriority === 'low') return false;
  const href = typeof src === 'string' ? src : '';
  if (/^data:/i.test(href) || !href && (typeof srcSet !== 'string' || !srcSet)) return false;
  const key = JSON.stringify(['preload', 'image', srcSet || href, srcSet ? sizes : undefined]);
  if (collecting?.has(key)) return false;
  hint(key, 'link', {
    rel: 'preload', as: 'image', href: srcSet ? undefined : href, imageSrcSet: srcSet,
    imageSizes: sizes, fetchPriority, crossOrigin: normalizeCrossOrigin(crossOrigin), referrerPolicy,
  });
  return true;
}

export function preload(href, options) {
  if (typeof href !== 'string' || !href || typeof options?.as !== 'string') return;
  const { as, imageSrcSet, imageSizes, fetchPriority, integrity, nonce, referrerPolicy, type, media } = options;
  const image = as === 'image' && typeof imageSrcSet === 'string' && imageSrcSet;
  const origin = as === 'font' ? '' : normalizeCrossOrigin(options.crossOrigin);
  hint(JSON.stringify(['preload', as, image || href, image ? imageSizes : undefined]), 'link', {
    rel: 'preload', as, href: image ? undefined : href, imageSrcSet, imageSizes,
    fetchPriority, integrity, nonce, referrerPolicy, type, media, crossOrigin: origin,
  });
}

export function preloadModule(href, options) {
  if (typeof href !== 'string' || !href) return;
  const as = options?.as;
  hint(JSON.stringify(['modulepreload', as ?? 'script', href]), 'link', {
    rel: 'modulepreload', href, as: as === 'script' ? undefined : as,
    crossOrigin: normalizeCrossOrigin(options?.crossOrigin), integrity: options?.integrity,
  });
}

export function preinit(href, options) {
  if (typeof href !== 'string' || !href) return;
  const integrity = options?.integrity;
  const origin = normalizeCrossOrigin(options?.crossOrigin);
  if (options?.as === 'style') {
    hint('style:' + href, 'link', { rel: 'stylesheet', href, 'data-precedence': options.precedence ?? 'default', integrity, crossOrigin: origin, fetchPriority: options.fetchPriority });
  } else if (options?.as === 'script') {
    hint('script:' + href, 'script', { src: href, async: true, integrity, crossOrigin: origin, nonce: options.nonce, fetchPriority: options.fetchPriority });
  }
}

export function preinitModule(href, options) {
  if (typeof href !== 'string' || !href || options?.as != null && options.as !== 'script') return;
  hint('script:' + href, 'script', {
    src: href, async: true, type: 'module', integrity: options?.integrity,
    crossOrigin: normalizeCrossOrigin(options?.crossOrigin), nonce: options?.nonce,
  });
}
