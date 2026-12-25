const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ANALYZER_PATH = path.resolve(__dirname, '../src/js/githubAnalyzer.js');
const CACHE_KEY = 'gaf_user_cache';
const HOUR_MS = 60 * 60 * 1000;

// Hand-made localStorage: a plain object behind getItem/setItem, so the cache
// can be seeded and inspected without a browser.
function stubLocalStorage() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); }
  };
  return store;
}

// Load a fresh copy of the module so every test starts with an empty cache.
function loadAnalyzer() {
  delete require.cache[ANALYZER_PATH];
  return require(ANALYZER_PATH);
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function okBody(overrides = {}) {
  return { languages: ['JavaScript'], topics: ['web'], stars: 3, activity: 'low', ...overrides };
}

test('githubAnalyzer: a cancelled request rejects with AbortError instead of an error state', async () => {
  stubLocalStorage();
  const { analyzeGitHubUser } = loadAnalyzer();

  const controller = new AbortController();
  let fetchCalls = 0;
  globalThis.fetch = (url, init) => {
    fetchCalls += 1;
    assert.strictEqual(init.signal, controller.signal, 'the caller signal is passed to fetch');
    controller.abort();
    const abort = new Error('The operation was aborted.');
    abort.name = 'AbortError';
    return Promise.reject(abort);
  };

  await assert.rejects(
    () => analyzeGitHubUser('octocat', { signal: controller.signal }),
    (err) => {
      assert.strictEqual(err.name, 'AbortError', 'the UI layer keys on err.name to stay silent');
      return true;
    }
  );
  assert.strictEqual(fetchCalls, 1);
});

test('githubAnalyzer: a cache hit inside the TTL does not trigger a second fetch', async () => {
  const store = stubLocalStorage();
  const cachedProfile = { languages: ['Python'], topics: [], stars: 10, activity: 'high' };
  store.set(CACHE_KEY, JSON.stringify({
    octocat: { ts: Date.now() - (HOUR_MS / 2), data: cachedProfile }
  }));

  const { analyzeGitHubUser } = loadAnalyzer();
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return jsonResponse(200, okBody());
  };

  const profile = await analyzeGitHubUser('  OctoCat  ');

  assert.strictEqual(fetchCalls, 0, 'no network request for a fresh cache entry');
  assert.deepStrictEqual(profile, cachedProfile, 'the username is trimmed and lowercased for the cache lookup');
});

test('githubAnalyzer: an entry past its TTL does refetch and replaces the cached entry', async () => {
  const store = stubLocalStorage();
  store.set(CACHE_KEY, JSON.stringify({
    octocat: {
      ts: Date.now() - (HOUR_MS + 1000),
      data: { languages: ['Python'], topics: [], stars: 10, activity: 'high' }
    }
  }));

  const { analyzeGitHubUser } = loadAnalyzer();
  let fetchCalls = 0;
  globalThis.fetch = async (url) => {
    fetchCalls += 1;
    assert.strictEqual(url, '/api/github?user=octocat');
    return jsonResponse(200, okBody());
  };

  const profile = await analyzeGitHubUser('octocat');

  assert.strictEqual(fetchCalls, 1, 'an expired entry is refetched');
  assert.deepStrictEqual(profile, { languages: ['JavaScript'], topics: ['web'], stars: 3, activity: 'low' });
  const saved = JSON.parse(store.get(CACHE_KEY));
  assert.deepStrictEqual(saved.octocat.data, profile, 'the new profile replaces the stale one');
  assert.ok(Date.now() - saved.octocat.ts < 1000, 'the new entry gets a fresh timestamp');
});

test('githubAnalyzer: a non-2xx response produces the error state the caller expects', async () => {
  stubLocalStorage();
  const { analyzeGitHubUser } = loadAnalyzer();

  const consoleError = console.error;
  console.error = () => {}; // the analyzer logs before it rethrows
  try {
    globalThis.fetch = async () => jsonResponse(404, { error: 'GitHub 404' });
    await assert.rejects(
      () => analyzeGitHubUser('ghost-user'),
      /GitHub user 'ghost-user' not found/
    );

    globalThis.fetch = async () => jsonResponse(500, null);
    await assert.rejects(
      () => analyzeGitHubUser('octocat'),
      /Failed to fetch user data: 500/
    );
  } finally {
    console.error = consoleError;
  }
});
