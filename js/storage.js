export class IDBStorage {
  constructor(dbName = "KaraokeKeyDB", storeName = "songs") {
    this.dbName = dbName;
    this.storeName = storeName;
    this.db = null;
  }

  async open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 2);
      request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
      };
      request.onsuccess = (e) => {
        this.db = e.target.result;
        resolve(this.db);
      };
      request.onerror = (e) => reject(e.target.error);
    });
  }

  async getTombstones() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("meta", "readonly");
      const req = tx.objectStore("meta").get("tombstones");
      req.onsuccess = () => {
        const record = req.result;
        resolve(record && record.value ? record.value : {});
      };
      req.onerror = () => reject(req.error);
    });
  }

  async saveTombstones(tombstones) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("meta", "readwrite");
      tx.objectStore("meta").put({ key: "tombstones", value: tombstones || {} });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getAll() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, "readonly");
      const store = tx.objectStore(this.storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async saveAll(songs) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, "readwrite");
      const store = tx.objectStore(this.storeName);
      store.clear();
      songs.forEach(song => store.put(song));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async put(song) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, "readwrite");
      const store = tx.objectStore(this.storeName);
      const req = store.put(song);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async delete(id) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(this.storeName, "readwrite");
      const store = tx.objectStore(this.storeName);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }
}

function songTimestamp(song) {
  if (!song) return 0;
  return Number(song.updatedAt) || Number(song.createdAt) || 0;
}

export const ANALYSIS_REQUESTS_COLLECTION = 'analysis_requests';
export const ANALYSIS_REQUEST_STATUSES = ['pending', 'processing', 'completed', 'failed'];
export const ANALYSIS_VOCAL_TYPES = ['auto', 'human', 'vocaloid'];

export function normalizeAnalysisTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '');
}

export function normalizeAnalysisVocalType(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return ANALYSIS_VOCAL_TYPES.includes(normalized) ? normalized : 'auto';
}

export function buildAnalysisRequestRecord(input = {}, options = {}) {
  const title = String(input.title ?? '').trim();
  if (!title) {
    throw new Error('title is required');
  }
  const now = Number(options.now) || Date.now();
  const createdAt = Number(input.createdAt) || now;
  const status = ANALYSIS_REQUEST_STATUSES.includes(input.status) ? input.status : 'pending';
  const source = input.source === 'external' || options.source === 'external' ? 'external' : 'app';
  const resultRange =
    input.resultRange && typeof input.resultRange === 'object'
      ? {
          low: input.resultRange.low ?? null,
          high: input.resultRange.high ?? null
        }
      : null;
  const songId = input.songId === null || input.songId === undefined || input.songId === ''
    ? null
    : String(input.songId);
  const youtubeUrl = typeof input.youtubeUrl === 'string' ? input.youtubeUrl.trim() : '';
  const id = options.id || input.id || `req-${now}-${Math.random().toString(36).slice(2, 10)}`;

  return {
    id: String(id),
    songId,
    title,
    artist: String(input.artist ?? '').trim(),
    vocalType: normalizeAnalysisVocalType(input.vocalType),
    youtubeUrl: youtubeUrl || null,
    source,
    status,
    resultRange,
    error: input.error ? String(input.error) : null,
    createdAt,
    updatedAt: Number(input.updatedAt) || createdAt
  };
}

export function isActiveAnalysisRequest(request) {
  return !!request && (request.status === 'pending' || request.status === 'processing');
}

export function mergeActiveAnalysisRequests(existing = [], incoming = [], dismissedIds = null) {
  const dismissed = dismissedIds instanceof Set
    ? dismissedIds
    : new Set(Array.isArray(dismissedIds) ? dismissedIds.map(String) : []);
  const byId = new Map();
  [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]
    .forEach(request => {
      if (!isActiveAnalysisRequest(request)) return;
      const id = request.id === null || request.id === undefined ? '' : String(request.id);
      if (id && dismissed.has(id)) return;
      const key = id || `${request.title || ''}:${request.createdAt || ''}`;
      byId.set(key, request);
    });
  return [...byId.values()].sort(
    (a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
  );
}

export function findMatchingAnalysisRequest(requests = [], criteria = {}) {
  const list = Array.isArray(requests) ? requests : [];
  const songId = criteria.songId ? String(criteria.songId) : null;
  const titleKey = normalizeAnalysisTitle(criteria.title);
  const artistKey = normalizeAnalysisTitle(criteria.artist);

  return (
    list.find(request => {
      if (!isActiveAnalysisRequest(request)) return false;
      if (songId && request.songId && String(request.songId) === songId) return true;
      if (!titleKey) return false;
      if (normalizeAnalysisTitle(request.title) !== titleKey) return false;
      const requestArtistKey = normalizeAnalysisTitle(request.artist);
      if (artistKey && requestArtistKey && requestArtistKey !== artistKey) return false;
      return true;
    }) || null
  );
}

function mergeTombstones(localTombstones, cloudTombstones) {
  const merged = {};
  const local = localTombstones || {};
  const cloud = cloudTombstones || {};
  const ids = new Set([...Object.keys(local), ...Object.keys(cloud)]);
  ids.forEach(id => {
    const localAt = Number(local[id]) || 0;
    const cloudAt = Number(cloud[id]) || 0;
    const deletedAt = Math.max(localAt, cloudAt);
    if (deletedAt > 0) merged[id] = deletedAt;
  });
  return merged;
}

export function mergeSongStates({ songs = [], tombstones = {}, cloudSongs = [], cloudTombstones = {} }) {
  const mergedTombstones = mergeTombstones(tombstones, cloudTombstones);
  const localMap = new Map(songs.map(song => [song.id, song]));
  const cloudMap = new Map(cloudSongs.map(song => [song.id, song]));
  const allIds = new Set([...localMap.keys(), ...cloudMap.keys()]);
  const mergedSongs = [];

  allIds.forEach(id => {
    const localSong = localMap.get(id);
    const cloudSong = cloudMap.get(id);
    let chosen = localSong || cloudSong;

    if (localSong && cloudSong) {
      const localTs = songTimestamp(localSong);
      const cloudTs = songTimestamp(cloudSong);
      chosen = cloudTs > localTs ? cloudSong : localSong;
    }

    const deletedAt = Number(mergedTombstones[id]) || 0;
    if (deletedAt > 0 && deletedAt >= songTimestamp(chosen)) {
      return;
    }
    if (deletedAt > 0) {
      delete mergedTombstones[id];
    }
    mergedSongs.push(chosen);
  });

  return { songs: mergedSongs, tombstones: mergedTombstones };
}

function tombstonesEqual(a, b) {
  const left = a || {};
  const right = b || {};
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(key => Number(left[key]) === Number(right[key]));
}

function snapshotDocs(snapshot) {
  if (!snapshot) return [];
  if (Array.isArray(snapshot.docs)) return snapshot.docs;
  const docs = [];
  if (typeof snapshot.forEach === 'function') {
    snapshot.forEach(doc => docs.push(doc));
  }
  return docs;
}

function recordsFromRequestSnapshot(snapshot) {
  const records = [];
  snapshotDocs(snapshot).forEach(doc => {
    const data = doc && typeof doc.data === 'function' ? doc.data() : doc?.data;
    if (!data) return;
    try {
      const record = buildAnalysisRequestRecord(
        { ...data, id: data.id || doc.id },
        { now: data.updatedAt || data.createdAt || Date.now() }
      );
      if (isActiveAnalysisRequest(record)) records.push(record);
    } catch (err) {
      console.warn('Invalid analysis request skipped:', err);
    }
  });
  return records;
}

export class CloudSync {
  constructor(config) {
    this.config = config;
    this.db = null;
    this.user = null;
    this.enabled = false;
    this.writeQueue = Promise.resolve();
    this.unsubscribe = null;
    this.requestsUnsubscribe = null;
    this.requestAnalysisInFlight = new Map();
  }

  async init() {
    try {
      if (this.config.apiKey !== "YOUR_API_KEY") {
        firebase.initializeApp(this.config);
        this.db = firebase.firestore();

        const authRes = await firebase.auth().signInAnonymously();
        this.user = authRes.user;
        this.enabled = true;
        return true;
      }
    } catch (e) {
      console.warn('Firebase init/sync skipped:', e);
    }
    return false;
  }

  async fetchActiveAnalysisRequests() {
    if (!this.enabled || !this.user || !this.db) return [];
    const col = this.db.collection(ANALYSIS_REQUESTS_COLLECTION);
    const records = [];
    for (const status of ['pending', 'processing']) {
      let snapshot = null;
      try {
        snapshot = typeof col.where === 'function'
          ? await col.where('status', '==', status).get()
          : await col.get();
      } catch (err) {
        console.warn('Analysis request query failed:', err);
        continue;
      }
      records.push(...recordsFromRequestSnapshot(snapshot));
    }
    const byId = new Map();
    records.forEach(record => byId.set(record.id, record));
    return [...byId.values()];
  }

  async findActiveAnalysisRequest(criteria = {}) {
    const active = await this.fetchActiveAnalysisRequests();
    return findMatchingAnalysisRequest(active, criteria);
  }

  async requestAnalysis(input = {}) {
    const record = buildAnalysisRequestRecord({ ...input, source: input.source || 'app' });
    if (!this.enabled || !this.user || !this.db) {
      throw new Error('Firebaseに接続できないため解析をリクエストできません。');
    }
    const artistKey = normalizeAnalysisTitle(record.artist);
    const titleKey = normalizeAnalysisTitle(record.title);
    const requestKey = record.songId
      ? `song:${record.songId}`
      : `title:${titleKey}:${artistKey}`;
    if (this.requestAnalysisInFlight.has(requestKey)) {
      return this.requestAnalysisInFlight.get(requestKey);
    }
    const promise = (async () => {
      const existing = await this.findActiveAnalysisRequest(record);
      if (existing) return { request: existing, duplicate: true };

      const col = this.db.collection(ANALYSIS_REQUESTS_COLLECTION);
      if (typeof col.doc === 'function') {
        const ref = col.doc(record.id);
        if (typeof ref.set === 'function') {
          await ref.set(record);
          return { request: record, duplicate: false };
        }
      }
      if (typeof col.add === 'function') {
        await col.add(record);
        return { request: record, duplicate: false };
      }
      throw new Error('解析リクエストの保存先に接続できません。');
    })();
    this.requestAnalysisInFlight.set(requestKey, promise);
    try {
      return await promise;
    } finally {
      if (this.requestAnalysisInFlight.get(requestKey) === promise) {
        this.requestAnalysisInFlight.delete(requestKey);
      }
    }
  }

  async cancelAnalysisRequest(requestId) {
    if (!this.enabled || !this.user || !this.db) {
      throw new Error('Firebaseに接続できないため解析リクエストをキャンセルできません。');
    }
    const id = String(requestId ?? '').trim();
    if (!id) throw new Error('request id is required');
    const col = this.db.collection(ANALYSIS_REQUESTS_COLLECTION);
    if (typeof col.doc !== 'function') {
      throw new Error('解析リクエストの保存先に接続できません。');
    }
    const ref = col.doc(id);
    if (typeof ref.delete === 'function') {
      await ref.delete();
      return true;
    }
    const update = { status: 'canceled', updatedAt: Date.now() };
    if (typeof ref.update === 'function') {
      await ref.update(update);
      return true;
    }
    if (typeof ref.set === 'function') {
      await ref.set(update, { merge: true });
      return true;
    }
    throw new Error('解析リクエストの保存先に接続できません。');
  }

  subscribeAnalysisRequests(onChange) {
    if (!this.enabled || !this.user || !this.db || typeof onChange !== 'function') return () => {};
    const col = this.db.collection(ANALYSIS_REQUESTS_COLLECTION);
    const query = typeof col.where === 'function'
      ? col.where('status', 'in', ['pending', 'processing'])
      : col;
    if (typeof query.onSnapshot !== 'function') return () => {};
    this.requestsUnsubscribe?.();
    this.requestsUnsubscribe = query.onSnapshot(
      snapshot => {
        onChange(recordsFromRequestSnapshot(snapshot));
      },
      err => console.warn('Analysis request snapshot error:', err)
    );
    return () => {
      this.requestsUnsubscribe?.();
      this.requestsUnsubscribe = null;
    };
  }

  async syncWithCloud({ songs, tombstones, idb, onCloudSongs, getLocalState, onCloudChange }) {
    if (!this.enabled || !this.user) return;

    try {
      const userDocRef = this.db.collection('appData').doc('karaoke');
      const doc = await userDocRef.get();

      const cloudData = doc.exists ? doc.data() : {};
      const cloudSongs = Array.isArray(cloudData.songs) ? cloudData.songs : [];
      const cloudTombstones =
        cloudData.deletedSongs && typeof cloudData.deletedSongs === 'object'
          ? cloudData.deletedSongs
          : {};

      if (doc.exists) {
        // The shared cloud document is authoritative at startup. In particular,
        // do not merge an older device cache back over it based on local timestamps.
        await idb.saveAll(cloudSongs);
        await idb.saveTombstones(cloudTombstones);
        await onCloudSongs(cloudSongs, cloudTombstones);
      } else {
        const latestLocal = typeof getLocalState === 'function'
          ? getLocalState()
          : { songs, tombstones };
        await userDocRef.set({
          songs: latestLocal.songs || [],
          deletedSongs: latestLocal.tombstones || {},
          updatedAt: Date.now()
        });
      }
      if (typeof onCloudChange === 'function' && typeof userDocRef.onSnapshot === 'function') {
        this.unsubscribe?.();
        this.unsubscribe = userDocRef.onSnapshot(snapshot => {
          if (!snapshot.exists) return;
          const data = snapshot.data() || {};
          onCloudChange(
            Array.isArray(data.songs) ? data.songs : [],
            data.deletedSongs && typeof data.deletedSongs === 'object' ? data.deletedSongs : {}
          ).catch(err => console.error('Cloud snapshot apply error:', err));
        }, err => console.error('Cloud snapshot error:', err));
      }
    } catch (err) {
      console.error('Cloud Sync Error:', err);
    }
  }

  async pushToCloud(songs, tombstones = {}) {
    if (!this.enabled || !this.user) return;
    const userDocRef = this.db.collection('appData').doc('karaoke');
    const doWrite = async () => {
      try {
        let result;
        if (typeof this.db.runTransaction === 'function') {
          await this.db.runTransaction(async transaction => {
            const doc = await transaction.get(userDocRef);
            const data = doc.exists ? doc.data() || {} : {};
            result = mergeSongStates({
              songs,
              tombstones,
              cloudSongs: Array.isArray(data.songs) ? data.songs : [],
              cloudTombstones: data.deletedSongs || {}
            });
            transaction.set(userDocRef, { songs: result.songs, deletedSongs: result.tombstones, updatedAt: Date.now() });
          });
        } else {
          const doc = await userDocRef.get();
          const data = doc.exists ? doc.data() || {} : {};
          result = mergeSongStates({
            songs, tombstones,
            cloudSongs: Array.isArray(data.songs) ? data.songs : [],
            cloudTombstones: data.deletedSongs || {}
          });
          await userDocRef.set({ songs: result.songs, deletedSongs: result.tombstones, updatedAt: Date.now() });
        }
        return result;
      } catch (e) {
        console.error('Push error:', e);
        throw e;
      }
    };
    const pending = this.writeQueue.then(doWrite, doWrite);
    this.writeQueue = pending.catch(() => {});
    return pending;
  }
}
