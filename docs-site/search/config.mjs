// whatfw.com docs search on Headband. The search box (../docs/search.js) asks a
// Headband index of the docs' titles, headings and text, and falls back to the
// site's own search-index.json when Headband does not answer.
//
// The index lives in zvndev's Headband project "What Framework docs"
// (5zYJyf2aLZlg), on its `main` branch. A Vercel production build fills it
// (build-step.mjs). The Vercel project `docs-site` holds two production-only
// env vars: WHAT_DOCS_SEARCH_KEY, a branch search key inlined into
// /docs/search.js (a search key is meant for browsers), and
// WHAT_DOCS_ADMIN_KEY, a branch admin key only the build's sync uses (a Secret).

/** The index uid. */
export const DOCS_SEARCH_INDEX = 'what-docs';

/** Where the box and the sync reach Headband, unless WHAT_DOCS_SEARCH_URL says otherwise. */
export const DOCS_SEARCH_DEFAULT_HOST = 'https://api.headband.dev';

/**
 * The index's settings. Searchable attributes are in ranking order: a match in
 * a title beats one in a heading, then the page's title, then prose, then code.
 * One typo from four letters ("signl"), two from eight. Ties go to the record
 * that comes first in the docs' reading order.
 */
export const DOCS_SEARCH_SETTINGS = {
  searchableAttributes: ['title', 'headings', 'pageTitle', 'body', 'code'],
  // `version` is displayed so the sync can read it back on every engine.
  displayedAttributes: ['id', 'page', 'anchor', 'title', 'pageTitle', 'group', 'body', 'version'],
  rankingRules: ['words', 'typo', 'proximity', 'attribute', 'sort', 'exactness', 'order:asc'],
  typoTolerance: { enabled: true, minWordSizeForTypos: { oneTypo: 4, twoTypos: 8 } },
};
