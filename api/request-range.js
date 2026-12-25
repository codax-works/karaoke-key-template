const ANALYSIS_REQUESTS_COLLECTION = 'analysis_requests';
const ACTIVE_STATUSES = ['pending', 'processing'];
const VOCAL_TYPES = ['auto', 'human', 'vocaloid'];

function getFirebaseConfig(overrides = {}) {
  return {
    apiKey:
      overrides.apiKey ||
      process.env.FIREBASE_API_KEY ||
      process.env.NEXT_PUBLIC_FIREBASE_API_KEY ||
      '',
    projectId:
      overrides.projectId ||
      process.env.FIREBASE_PROJECT_ID ||
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
      ''
  };
}

function normalizeTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '');
}

function normalizeVocalType(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return VOCAL_TYPES.includes(normalized) ? normalized : 'auto';
}

const MAX_TITLE_LENGTH = 200;
const MAX_ARTIST_LENGTH = 200;
const MAX_ACTIVE_REQUESTS = 50;

function validateRequestInput(input = {}) {
  const title = String(input.title ?? '').trim();
  const artist = String(input.artist ?? '').trim();
  const youtubeUrl = typeof input.youtubeUrl === 'string' ? input.youtubeUrl.trim() : '';
  if (!title) throw new Error('title is required');
  if (title.length > MAX_TITLE_LENGTH) throw new Error('title is too long');
  if (artist.length > MAX_ARTIST_LENGTH) throw new Error('artist is too long');
  if (youtubeUrl) {
    let parsed;
    try { parsed = new URL(youtubeUrl); } catch { throw new Error('youtubeUrl is invalid'); }
    const host = parsed.hostname.toLowerCase();
    if (!['youtube.com','www.youtube.com','m.youtube.com','music.youtube.com','youtu.be'].includes(host)) {
      throw new Error('youtubeUrl must be a YouTube URL');
    }
  }
  return { title, artist, youtubeUrl };
}

function toFirestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: 'NULL_VALUE' };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(toFirestoreValue) } };
  }
  if (typeof value === 'object') {
    return {
      mapValue: {
        fields: Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, toFirestoreValue(item)])
        )
      }
    };
  }
  return { nullValue: 'NULL_VALUE' };
}

function fromFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return Boolean(value.booleanValue);
  if ('nullValue' in value) return null;
  if ('mapValue' in value) return fieldsToObject(value.mapValue?.fields || {});
  if ('arrayValue' in value) {
    return (value.arrayValue?.values || []).map(fromFirestoreValue);
  }
  return null;
}

function fieldsToObject(fields) {
  const result = {};
  Object.entries(fields || {}).forEach(([key, value]) => {
    result[key] = fromFirestoreValue(value);
  });
  return result;
}

function buildRequestRecord(input = {}, options = {}) {
  const { title, artist, youtubeUrl } = validateRequestInput(input);
  const now = Number(options.now) || Date.now();
  const id =
    options.id ||
    `req-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    songId:
      input.songId === null || input.songId === undefined || input.songId === ''
        ? null
        : String(input.songId),
    title,
    artist,
    vocalType: normalizeVocalType(input.vocalType),
    youtubeUrl: youtubeUrl || null,
    source: input.source === 'app' ? 'app' : 'external',
    status: 'pending',
    resultRange: null,
    error: null,
    createdAt: now,
    updatedAt: now
  };
}

async function signInAnonymously({ apiKey, projectId }, fetchImpl) {
  const response = await fetchImpl(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnSecureToken: true })
    }
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.idToken) {
    throw new Error(
      `Firebase anonymous auth failed (${response.status}): ${
        data.error?.message || 'unknown error'
      }`
    );
  }
  return { idToken: data.idToken, projectId };
}

async function queryRequestsByStatus(projectId, idToken, status, fetchImpl) {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/(default)/documents:runQuery`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: ANALYSIS_REQUESTS_COLLECTION }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'status' },
            op: 'EQUAL',
            value: { stringValue: status }
          }
        }
      }
    })
  });
  const rows = await response.json().catch(() => []);
  if (!response.ok) {
    throw new Error(
      `Firestore query failed (${response.status}): ${
        Array.isArray(rows) ? JSON.stringify(rows) : rows.error?.message || 'unknown error'
      }`
    );
  }
  return (Array.isArray(rows) ? rows : [])
    .map(row => row.document)
    .filter(Boolean)
    .map(document => {
      const record = fieldsToObject(document.fields || {});
      const docId = String(document.name || '').split('/').pop();
      return { ...record, id: record.id || docId };
    });
}

function findDuplicate(requests, candidate) {
  const candidateTitle = normalizeTitle(candidate.title);
  const candidateArtist = normalizeTitle(candidate.artist);
  return (
    requests.find(existing => {
      if (!ACTIVE_STATUSES.includes(existing.status)) return false;
      if (candidate.songId && existing.songId && String(existing.songId) === candidate.songId) {
        return true;
      }
      if (normalizeTitle(existing.title) !== candidateTitle) return false;
      const existingArtist = normalizeTitle(existing.artist);
      if (candidateArtist && existingArtist && candidateArtist !== existingArtist) {
        return false;
      }
      return true;
    }) || null
  );
}

async function createDocument(projectId, idToken, record, fetchImpl) {
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/(default)/documents/${ANALYSIS_REQUESTS_COLLECTION}/${encodeURIComponent(
    record.id
  )}?currentDocument.exists=false`;
  const fields = Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, toFirestoreValue(value)])
  );
  const response = await fetchImpl(url, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({ fields })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      `Firestore write failed (${response.status}): ${
        data.error?.message || 'unknown error'
      }`
    );
  }
  return record;
}

async function createAnalysisRequest(input, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is not available in this runtime');
  }
  const config = getFirebaseConfig(options.firebaseConfig || {});
  if (!config.apiKey || !config.projectId) throw new Error('Firebase API key and project ID are not configured');
  const record = buildRequestRecord(input, { now: options.now });
  const auth = await signInAnonymously(config, fetchImpl);

  let activeCount = 0;
  for (const status of ACTIVE_STATUSES) {
    const existing = await queryRequestsByStatus(
      auth.projectId,
      auth.idToken,
      status,
      fetchImpl
    );
    activeCount += existing.length;
    const duplicate = findDuplicate(existing, record);
    if (duplicate) {
      return { request: duplicate, duplicate: true };
    }
  }

  if (activeCount >= MAX_ACTIVE_REQUESTS) {
    const err = new Error('Analysis request queue is full');
    err.statusCode = 429;
    throw err;
  }
  await createDocument(auth.projectId, auth.idToken, record, fetchImpl);
  return { request: record, duplicate: false };
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (err) {
      res.status(400).json({ error: 'Invalid JSON body.' });
      return;
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: 'JSON object body is required.' });
    return;
  }

  let validated;
  try {
    validated = validateRequestInput(body);
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }
  const { title } = validated;

  try {
    const result = await createAnalysisRequest({
      songId: body.songId ?? null,
      title,
      artist: validated.artist,
      vocalType: body.vocalType ?? 'auto',
      youtubeUrl: validated.youtubeUrl,
      source: body.source === 'app' ? 'app' : 'external'
    });
    res.status(result.duplicate ? 200 : 201).json({
      id: result.request.id,
      status: result.request.status,
      duplicate: result.duplicate,
      request: result.request
    });
  } catch (err) {
    console.error('request-range failed:', err);
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Internal server error' });
  }
}

module.exports = handler;
module.exports.handler = handler;
module.exports.createAnalysisRequest = createAnalysisRequest;
module.exports.buildRequestRecord = buildRequestRecord;
module.exports._private = {
  toFirestoreValue,
  fromFirestoreValue,
  fieldsToObject,
  findDuplicate,
  normalizeTitle,
  getFirebaseConfig
};
