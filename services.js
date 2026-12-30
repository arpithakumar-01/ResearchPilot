import { createHash, randomBytes } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const unavailable = () => Object.assign(new Error('Service is temporarily busy. Please try again.'), { status: 503 });

export async function createServices() {
  const production = process.env.NODE_ENV === 'production';
  if (production && !process.env.REDIS_URL) throw new Error('Production requires REDIS_URL.');
  let redis;
  if (process.env.REDIS_URL) {
    const { createClient } = await import('redis');
    redis = createClient({
      url: process.env.REDIS_URL, disableOfflineQueue: true, commandsQueueMaxLength: 1000,
      socket: { connectTimeout: 3000, reconnectStrategy: retries => retries > 5 ? new Error('Cache unavailable.') : Math.min(1000 + retries * 500, 10000) }
    });
    redis.on('error', () => console.error('Shared cache connection failed.'));
    await redis.connect();
  }
  const local = new Map();
  const limitEntries = 20000;
  function localGet(key) {
    const item = local.get(key);
    if (!item) return null;
    if (item.expires <= Date.now()) { local.delete(key); return null; }
    return item.value;
  }
  function localSet(key, value, seconds) {
    if (local.size >= limitEntries && !local.has(key)) {
      for (const [k, item] of local) if (item.expires <= Date.now()) local.delete(k);
      if (local.size >= limitEntries) return false;
    }
    local.set(key, { value, expires: Date.now() + seconds * 1000 });
    return true;
  }
  async function rate(key, limit, seconds) {
    key = 'rp:rate:' + digest(key);
    if (redis) {
      try {
        const count = await redis.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n", { keys: [key], arguments: [String(seconds)] });
        return Number(count) <= limit;
      } catch { throw unavailable(); }
    }
    const old = Number(localGet(key) || 0);
    return localSet(key, old + 1, seconds) && old < limit;
  }
  async function get(key) {
    if (!redis) return localGet(key);
    try { return await redis.get(key); } catch { throw unavailable(); }
  }
  async function put(key, value, seconds) {
    if (!redis) return localSet(key, value, seconds);
    try { await redis.set(key, value, { EX: seconds }); } catch { throw unavailable(); }
  }
  async function lock(key) {
    const value = randomBytes(16).toString('hex');
    if (!redis) {
      if (localGet(key)) return null;
      return localSet(key, value, 12) ? value : null;
    }
    try { return await redis.set(key, value, { NX: true, EX: 12 }) ? value : null; } catch { throw unavailable(); }
  }
  async function unlock(key, value) {
    if (!redis) { if (localGet(key) === value) local.delete(key); return; }
    try { await redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end; return 0", { keys: [key], arguments: [value] }); } catch {}
  }
  let active = 0;
  const inflight = new Map();
  function abstract(index) {
    if (!index || typeof index !== 'object') return '';
    const words = [];
    for (const [word, positions] of Object.entries(index)) {
      if (!Array.isArray(positions)) continue;
      for (const position of positions) if (Number.isInteger(position) && position >= 0 && position < 10000) words[position] = word;
    }
    return words.filter(Boolean).join(' ').slice(0, 10000);
  }
  function safeUrl(value) {
    try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href.slice(0, 2048) : ''; } catch { return ''; }
  }
  async function search(input) {
    const search = typeof input.search === 'string' ? input.search.trim() : '';
    const from = input.from || '';
    const to = input.to || '';
    const sort = input.sort || 'relevance_score:desc';
    const cursor = input.cursor || '*';
    if (search.length > 250 || (from && !/^(19|20)\d{2}$/.test(from)) || (to && !/^(19|20)\d{2}$/.test(to)) ||
        (from && to && Number(from) > Number(to)) || !['relevance_score:desc', 'publication_date:desc', 'cited_by_count:desc'].includes(sort) ||
        typeof cursor !== 'string' || cursor.length > 1000 || typeof input.oa !== 'boolean') {
      throw Object.assign(new Error('Invalid search filters.'), { status: 400 });
    }
    const params = { search, from, to, sort, cursor, oa: input.oa };
    const key = 'rp:papers:' + digest(JSON.stringify(params));
    const cached = await get(key);
    if (cached) return JSON.parse(cached);
    if (inflight.has(key)) return inflight.get(key);
    if (active >= Number(process.env.SEARCH_CONCURRENCY || 24)) throw unavailable();
    active++;
    const work = (async () => {
      const lockKey = key + ':lock';
      let lease;
      try {
        lease = await lock(lockKey);
        if (!lease) throw unavailable();
        if (!(await rate('openalex:global', Number(process.env.UPSTREAM_PER_MINUTE || 300), 60))) throw unavailable();
        const url = new URL('https://api.openalex.org/works');
        url.searchParams.set('per_page', '10');
        url.searchParams.set('select', 'id,doi,title,publication_year,authorships,abstract_inverted_index,primary_location,open_access');
        url.searchParams.set('sort', !search && sort === 'relevance_score:desc' ? 'publication_date:desc' : sort);
        url.searchParams.set('cursor', cursor);
        if (search) url.searchParams.set('search', search);
        const filters = [];
        if (from) filters.push('from_publication_date:' + from + '-01-01');
        if (to) filters.push('to_publication_date:' + to + '-12-31');
        if (input.oa) filters.push('open_access.is_oa:true');
        if (filters.length) url.searchParams.set('filter', filters.join(','));
        if (process.env.OPENALEX_API_KEY) url.searchParams.set('api_key', process.env.OPENALEX_API_KEY);
        const response = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } });
        if (!response.ok) throw unavailable();
        const reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 2 * 1024 * 1024) { await reader.cancel(); throw unavailable(); }
          chunks.push(Buffer.from(part.value));
        }
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const results = (Array.isArray(data.results) ? data.results : []).slice(0, 10).map(item => ({
          id: safeUrl(item.id), doi: safeUrl(item.doi), title: String(item.title || '').slice(0, 1000),
          publication_year: item.publication_year,
          authorships: (item.authorships || []).slice(0, 20).map(a => ({ author: { display_name: String(a.author?.display_name || '').slice(0, 200) } })),
          abstract_text: abstract(item.abstract_inverted_index),
          primary_location: { landing_page_url: safeUrl(item.primary_location?.landing_page_url), source: { display_name: String(item.primary_location?.source?.display_name || '').slice(0, 300) } },
          open_access: { is_oa: Boolean(item.open_access?.is_oa) }
        }));
        const result = { results, meta: { next_cursor: typeof data.meta?.next_cursor === 'string' ? data.meta.next_cursor : null } };
        await put(key, JSON.stringify(result), 180);
        return result;
      } catch (error) {
        if (error.status) throw error;
        throw unavailable();
      } finally { active--; if (lease) await unlock(lockKey, lease); }
    })();
    inflight.set(key, work);
    try { return await work; } finally { inflight.delete(key); }
  }
  return {
    rate, search,
    ready: async () => {
      if (redis) {
        try { await redis.ping(); } catch { throw unavailable(); }
      }
    },
    close: async () => { if (redis) await redis.quit(); }
  };
}
