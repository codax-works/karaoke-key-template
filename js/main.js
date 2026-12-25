import { INITIAL_SONGS_DATA } from '../data/initialSongs.js';
import { firebaseConfig, getStatusDefinition } from './config.js';
import { getSongSortMeta, normalizeSearchText } from './kana.js';
import { IDBStorage, CloudSync, mergeSongStates, findMatchingAnalysisRequest, mergeActiveAnalysisRequests } from './storage.js';
import { AppState } from './state.js';
import {
  escapeHtml,
  formatKeyVal,
  updateFilterUI,
  updateActiveIndexLabel,
  renderList,
  renderDetail,
  renderDetailWantToSingBtn,
  renderFormFindKey,
  renderFormKeys,
  renderFormRange,
  renderFormYouTube,
  renderVocalRangeModal,
  renderVocalAnalysisModal,
  renderSongDetailModal,
  setupEventListeners
} from './ui.js';
import { noteToMidi, midiToNote, calcShiftedRange, normalizeMyRange } from './vocalRange.js';

const MIGRATION_FIELD_FIXES = {
  's-6': [{ field: 'artist', from: '西沢さんP / TOKOTOKO', to: '西沢さんP' }],
  's-322': [{ field: 'artist', from: '西沢さんP / TOKOTOKO', to: '西沢さんP' }],
  's-114': [{ field: 'artist', from: 'BuzzG', to: 'buzzG' }],
  's-301': [{ field: 'artist', from: 'Orangstar', to: 'Orangestar' }],
  's-139': [{ field: 'title', from: '金曜日のおおはよう', to: '金曜日のおはよう' }],
  's-217': [{ field: 'titleReading', from: 'チュウニョウゲキハツボーイ', to: 'チュウビョウゲキハツボーイ' }]
};

function normalizeImportedStatus(value) {
  const raw = String(value ?? '').trim();
  const normalized = raw.normalize('NFKC').toLocaleLowerCase('ja');
  if (['verified', '⭕', '⭕️', '○', '〇', '歌える'].includes(normalized)) return 'verified';
  if (['uncertain', '△', '微妙'].includes(normalized)) return 'uncertain';
  if (['guess', '?', '？', '分からん', 'わからん'].includes(normalized)) return 'guess';
  return null;
}

export function migrateStoredSongs(songs) {
  const initialById = new Map(INITIAL_SONGS_DATA.map(song => [song.id, song]));
  const changedSongs = [];

  songs.forEach(song => {
    if (!song || typeof song !== 'object') return;

    let changed = false;
    const initialSong = initialById.get(song.id);

    if (initialSong) {
      (MIGRATION_FIELD_FIXES[song.id] || []).forEach(({ field, from, to }) => {
        if (song[field] === from) {
          song[field] = to;
          changed = true;
        }
      });

      const hasTitleReading =
        song.titleReading !== undefined &&
        song.titleReading !== null &&
        String(song.titleReading).trim() !== '';
      if (!hasTitleReading && initialSong.titleReading) {
        song.titleReading = initialSong.titleReading;
        changed = true;
      }
      if ((!song.artistReading || !String(song.artistReading).trim()) && initialSong.artistReading) {
        song.artistReading = initialSong.artistReading;
        changed = true;
      }

      // `null` is a valid, intentional value: users may clear a song's range.
      // Only backfill records from before the range field existed.
      if (!Object.prototype.hasOwnProperty.call(song, 'range') && initialSong.range) {
        song.range = { ...initialSong.range };
        changed = true;
      }
    }

    if (!Object.prototype.hasOwnProperty.call(song, 'score')) { song.score = null; changed = true; }

    if (song.isBaseline === undefined) {
      const currentKey = (song.keys || []).find(key => key && key.status === 'verified') || (song.keys || [])[0];
      const actual = currentKey && song.range
        ? calcShiftedRange(song.range, currentKey.value, Boolean(currentKey.octaveDown))
        : null;
      const actualHigh = actual ? Math.max(noteToMidi(actual.high) ?? -Infinity, noteToMidi(actual.falsetto) ?? -Infinity) : null;
      song.isBaseline = Boolean(currentKey?.status === 'verified' && Number.isFinite(actualHigh) && actualHigh >= noteToMidi('hiA') && actualHigh <= noteToMidi('hiC'));
      changed = true;
    }

    if (Array.isArray(song.keys)) {
      song.keys.forEach(key => {
        if (!key || typeof key !== 'object') return;
        if (!Object.prototype.hasOwnProperty.call(key, 'octaveDown')) {
          const memo = typeof key.memo === 'string' ? key.memo : '';
          key.octaveDown = memo.includes('オク下');
          changed = true;
        }
      });
    }

    if (changed) changedSongs.push(song);
  });

  return changedSongs;
}

class KaraokeKeyApp extends AppState {
  constructor() {
    super();
    this.idb = new IDBStorage();
    this.cloud = new CloudSync(firebaseConfig);
    this.tombstones = {};
    this.vocalEntrySort = 'high';
    this.returnToVocalRange = false;
    this.cloudReady = false;
    this.pendingCloudState = null;
    this.loadError = null;
    this.firebaseReady = null;
    this.myRange = this.loadMyRange();
  }

  loadMyRange() {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('karaoke-key-my-range') : null;
      return normalizeMyRange(raw ? JSON.parse(raw) : null);
    } catch {
      return normalizeMyRange(null);
    }
  }

  persistMyRange() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('karaoke-key-my-range', JSON.stringify(this.myRange));
      }
    } catch {
      // localStorage may be unavailable in private or restricted contexts.
    }
  }

  setMyRangeField(field, value) {
    if (field !== 'low' && field !== 'high') return;
    const candidate = { ...(this.myRange || {}), [field]: value || null };
    const lowMidi = noteToMidi(candidate.low);
    const highMidi = noteToMidi(candidate.high);
    if (lowMidi === null || highMidi === null) {
      renderVocalRangeModal(this);
      return;
    }
    if (lowMidi > highMidi) {
      this.showToast('マイ音域の最低音は最高音以下にしてください。');
      renderVocalRangeModal(this);
      return;
    }
    this.myRange = normalizeMyRange(candidate);
    this.persistMyRange();
    renderVocalRangeModal(this);
    if (this.currentView === 'list') renderList(this);
    else if (this.currentView === 'detail' && this.selectedSongId) renderDetail(this);
  }

  get firebaseEnabled() {
    return this.cloud.enabled;
  }

  get db() {
    return this.cloud.db;
  }

  get user() {
    return this.cloud.user;
  }

  async init() {
    try {
      await this.idb.open();
      this.tombstones = await this.idb.getTombstones();
      await this.loadLocalSongs();
    } catch (error) {
      this.loadError = error?.message || '曲データを読み込めませんでした';
    }

    if (!history.state) {
      history.replaceState({ view: 'list', param: null }, '');
    }

    setupEventListeners(this);

    const initialState = history.state || { view: 'list', param: null };
    this.navigate(initialState.view, initialState.param, false);

    this.firebaseReady = this.initFirebase();
  }

  async retryLoadSongs() {
    this.loadError = null;
    try {
      await this.idb.open();
      this.tombstones = await this.idb.getTombstones();
      await this.loadLocalSongs();
      renderList(this);
    } catch (error) {
      this.loadError = error?.message || '曲データを読み込めませんでした';
      renderList(this);
    }
  }

  async loadLocalSongs() {
    let stored = await this.idb.getAll();
    if (!stored || stored.length === 0) {
      stored = JSON.parse(JSON.stringify(INITIAL_SONGS_DATA));
      migrateStoredSongs(stored);
      await this.idb.saveAll(stored);
    } else {
      const migratedSongs = migrateStoredSongs(stored);
      for (const song of migratedSongs) {
        await this.idb.put(song);
      }
    }
    this.songs = stored;
    this.rebuildSongMetaCache();
  }

  rebuildSongMetaCache() {
    this.songMetaCache = new Map();
    this.songs.forEach(song => {
      this.songMetaCache.set(song.id, getSongSortMeta(song));
    });
  }

  cacheSongMeta(song) {
    this.songMetaCache.set(song.id, getSongSortMeta(song));
  }

  getSongMeta(song) {
    let meta = this.songMetaCache.get(song.id);
    if (!meta) {
      meta = getSongSortMeta(song);
      this.songMetaCache.set(song.id, meta);
    }
    return meta;
  }

  async initFirebase() {
    try {
      const initialized = await this.cloud.init();
      if (initialized) {
        await this.syncWithCloud();
        try {
          const versionBeforeFetch = this.analysisRequestsVersion;
          const fetched = await this.cloud.fetchActiveAnalysisRequests();
          const allowed = fetched.filter(
            request => !this.dismissedAnalysisRequestIds.has(String(request.id))
          );
          this.analysisRequests = versionBeforeFetch === this.analysisRequestsVersion
            ? allowed
            : mergeActiveAnalysisRequests(
                this.analysisRequests,
                allowed,
                this.dismissedAnalysisRequestIds
              );
          this.analysisRequestsVersion += 1;
          this.rerenderAnalysisViews();
        } catch (err) {
          console.warn('Analysis requests fetch skipped:', err);
        }
        this.cloud.subscribeAnalysisRequests(requests => {
          const allowed = (Array.isArray(requests) ? requests : []).filter(
            request => !this.dismissedAnalysisRequestIds.has(String(request.id))
          );
          this.analysisRequests = mergeActiveAnalysisRequests(
            [],
            allowed,
            this.dismissedAnalysisRequestIds
          );
          this.analysisRequestsVersion += 1;
          this.rerenderAnalysisViews();
        });
      }
    } catch (e) {
      console.warn('Firebase init/sync skipped:', e);
    }
    this.cloudReady = true;
    if (this.pendingCloudState && this.cloud.enabled) {
      const pending = this.pendingCloudState;
      this.pendingCloudState = null;
    this.loadError = null;
      await this.pushStateToCloud(pending);
    }
    if (new URLSearchParams(window.location.search).get('import') === '1') {
      this.openBulkImportModal();
    }
  }

  openBulkImportModal() {
    document.getElementById('bulk-import-modal')?.classList.remove('hidden');
  }

  closeBulkImportModal() {
    document.getElementById('bulk-import-modal')?.classList.add('hidden');
  }

  async importVocalRanges() {
    const input = document.getElementById('bulk-import-json');
    const resultEl = document.getElementById('bulk-import-result');
    if (!input || !resultEl) return;

    let rows;
    try {
      rows = JSON.parse(input.value);
      if (!Array.isArray(rows)) throw new Error('JSONの最上位は配列にしてください。');
    } catch (error) {
      resultEl.textContent = `JSONエラー: ${error.message}`;
      resultEl.classList.remove('hidden');
      return;
    }

    const normalizeTitle = value => String(value ?? '')
      .normalize('NFKC')
      .toLocaleLowerCase('ja')
      .replace(/[\s\u3000]/g, '');
    const songMap = new Map();
    this.songs.forEach(song => {
      const key = normalizeTitle(song.title);
      if (!songMap.has(key)) songMap.set(key, song);
    });

    let updated = 0;
    let added = 0;
    const unmatched = [];
    const now = Date.now();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const title = String(row.title ?? '').trim();
      if (!title) { unmatched.push('(曲名なし)'); continue; }
      let song = songMap.get(normalizeTitle(title));
      const lowSpecified = Object.prototype.hasOwnProperty.call(row, 'low');
      const highSpecified = Object.prototype.hasOwnProperty.call(row, 'high');
      const low = typeof row.low === 'string' ? row.low.trim() : row.low;
      const high = typeof row.high === 'string' ? row.high.trim() : row.high;
      const importedEstimated = row.estimated === true;
      const importedStatus = normalizeImportedStatus(row.status);

      if (!song) {
        const keyValue = row.key === undefined || row.key === null || row.key === '' ? 0 : Number(row.key);
        const newSong = {
          id: 'song-' + now + '-' + Math.floor(Math.random() * 1000000),
          title,
          artist: typeof row.artist === 'string' ? row.artist : '',
          keys: [{ value: Number.isFinite(keyValue) ? keyValue : 0, status: importedStatus || 'guess', memo: '', octaveDown: typeof row.octaveDown === 'boolean' ? row.octaveDown : false }],
          isBaseline: row.isBaseline === true,
          range: lowSpecified || highSpecified ? { low: lowSpecified ? low : '', high: highSpecified ? high : '', estimated: importedEstimated } : null,
          memo: '', youtube: [], wantToSing: false, score: null,
          createdAt: now, updatedAt: now
        };
        this.songs.unshift(newSong);
        songMap.set(normalizeTitle(title), newSong);
        await this.idb.put(newSong);
        this.cacheSongMeta(newSong);
        added++;
        continue;
      }

      let rowChanged = false;
      if (typeof row.artist === 'string') { song.artist = row.artist; rowChanged = true; }
      if (lowSpecified || highSpecified) {
        song.range = {
          ...(song.range || {}),
          ...(lowSpecified ? { low } : {}),
          ...(highSpecified ? { high } : {}),
          estimated: importedEstimated
        };
        rowChanged = true;
      } else if (typeof row.estimated === 'boolean' && song.range && typeof song.range === 'object') {
        song.range = { ...song.range, estimated: importedEstimated };
        rowChanged = true;
      }
      if (typeof row.isBaseline === 'boolean') { song.isBaseline = row.isBaseline; rowChanged = true; }
      if (importedStatus && Array.isArray(song.keys)) {
        song.keys = song.keys.map(key => ({ ...key, status: importedStatus }));
        rowChanged = true;
      }
      if (row.key !== undefined && Number.isFinite(Number(row.key)) && Array.isArray(song.keys)) {
        song.keys = song.keys.map((key, index) => index === 0 ? { ...key, value: Number(row.key) } : key);
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(row, 'score')) {
        const score = row.score === null ? null : Number(row.score);
        if (row.score === null || (Number.isFinite(score) && score >= 0 && score <= 100)) { song.score = score; rowChanged = true; }
      }
      if (typeof row.octaveDown === 'boolean' && Array.isArray(song.keys)) {
        song.keys = song.keys.map(key => ({ ...key, octaveDown: row.octaveDown }));
        rowChanged = true;
      }
      if (!rowChanged) continue;
      song.updatedAt = now;
      await this.idb.put(song);
      this.cacheSongMeta(song);
      updated++;
    }

    await this.pushToCloud();
    if (this.currentView === 'detail' && this.songs.some(song => song.id === this.selectedSongId)) renderDetail(this);
    else renderList(this);
    if (!document.getElementById('vocal-range-modal')?.classList.contains('hidden')) renderVocalRangeModal(this);
    resultEl.textContent = `更新: ${updated}件 / 新規追加: ${added}件 / 未処理: ${unmatched.length}件${unmatched.length ? `（${unmatched.join('、')}）` : ''}`;
    resultEl.classList.remove('hidden');
  }

  getActiveAnalysisRequestForSong(songOrId) {
    const song = typeof songOrId === 'string'
      ? this.songs.find(item => item.id === songOrId)
      : songOrId;
    if (!song) return null;
    return findMatchingAnalysisRequest(this.analysisRequests, {
      songId: song.id,
      title: song.title,
      artist: song.artist
    });
  }

  isAnalysisRequestSubmitting(songOrId) {
    const id = songOrId === null || songOrId === undefined ? '' : String(songOrId);
    if (!id) return false;
    return this.analysisRequestSubmittingIds.has(id) || this.analysisRequestInFlight.has(id);
  }

  getAnalysisRequestError(songOrId) {
    const id = songOrId === null || songOrId === undefined ? '' : String(songOrId);
    if (!this.analysisRequestError) return '';
    if (this.analysisRequestErrorSongId && this.analysisRequestErrorSongId !== id) return '';
    return this.analysisRequestError;
  }

  clearAnalysisRequestError(songOrId) {
    const id = songOrId === null || songOrId === undefined ? '' : String(songOrId);
    if (!this.analysisRequestError) return;
    if (!this.analysisRequestErrorSongId || this.analysisRequestErrorSongId === id) {
      this.analysisRequestError = null;
      this.analysisRequestErrorSongId = null;
    }
  }

  upsertAnalysisRequest(record) {
    if (!record) return;
    const id = record.id === null || record.id === undefined ? '' : String(record.id);
    if (!id || this.dismissedAnalysisRequestIds.has(id)) return;
    const active = record.status === 'pending' || record.status === 'processing';
    const next = this.analysisRequests.filter(item => String(item.id) !== id);
    if (active) next.push(record);
    this.analysisRequests = next.sort(
      (a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
    );
    this.analysisRequestsVersion += 1;
  }

  requestAnalysisForSong(songId, overrides = {}) {
    const targetSongId = songId || this.selectedSongId;
    const song = this.songs.find(item => item.id === targetSongId);
    const title = String(overrides.title ?? song?.title ?? '').trim();
    if (!title) return Promise.resolve(null);
    const requestKey = String(song?.id ?? overrides.songId ?? targetSongId ?? title);
    if (this.analysisRequestInFlight.has(requestKey)) {
      return this.analysisRequestInFlight.get(requestKey);
    }
    const youtubeUrl = overrides.youtubeUrl
      ?? (Array.isArray(song?.youtube) ? (song.youtube.find(item => item && item.url)?.url || '') : '');
    this.analysisRequestSubmittingIds.add(requestKey);
    this.clearAnalysisRequestError(requestKey);
    this.rerenderAnalysisViews();

    const promise = Promise.resolve().then(async () => {
      let result = null;
      let failure = null;
      try {
        if (!this.cloud.enabled && this.firebaseReady) {
          await this.firebaseReady;
        }
        result = await this.cloud.requestAnalysis({
          songId: song?.id ?? overrides.songId ?? targetSongId ?? null,
          title,
          artist: overrides.artist ?? song?.artist ?? '',
          vocalType: overrides.vocalType || 'auto',
          youtubeUrl,
          source: 'app'
        });
      } catch (err) {
        console.error('Analysis request failed:', err);
        failure = err?.message || String(err);
      }
      this.analysisRequestSubmittingIds.delete(requestKey);
      this.analysisRequestInFlight.delete(requestKey);
      if (result?.request) {
        this.upsertAnalysisRequest(result.request);
        this.clearAnalysisRequestError(requestKey);
      } else if (failure) {
        this.analysisRequestError = failure;
        this.analysisRequestErrorSongId = requestKey;
        this.showToast(`解析リクエストに失敗しました: ${failure}`);
      }
      this.rerenderAnalysisViews();
      return result;
    });
    this.analysisRequestInFlight.set(requestKey, promise);
    return promise;
  }

  async cancelAnalysisRequest(requestId) {
    const id = String(requestId ?? '').trim();
    if (!id || this.analysisRequestCancellingIds.has(id)) return false;
    const target = this.analysisRequests.find(item => String(item.id) === id);
    this.analysisRequestCancellingIds.add(id);
    this.rerenderAnalysisViews();
    try {
      if (!this.cloud.enabled && this.firebaseReady) {
        await this.firebaseReady;
      }
      await this.cloud.cancelAnalysisRequest(id);
      this.dismissedAnalysisRequestIds.add(id);
      this.analysisRequests = this.analysisRequests.filter(item => String(item.id) !== id);
      this.analysisRequestsVersion += 1;
      if (target?.songId) this.clearAnalysisRequestError(String(target.songId));
      return true;
    } catch (err) {
      console.error('Analysis request cancel failed:', err);
      const message = err?.message || String(err);
      this.analysisRequestError = message;
      this.analysisRequestErrorSongId = target?.songId ? String(target.songId) : null;
      this.showToast(`解析リクエストのキャンセルに失敗しました: ${message}`);
      return false;
    } finally {
      this.analysisRequestCancellingIds.delete(id);
      this.rerenderAnalysisViews();
    }
  }

  showToast(message, type = 'error') {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return;
    let toast = document.getElementById('app-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'app-toast';
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    toast.className = `fixed left-1/2 bottom-5 z-[100] -translate-x-1/2 max-w-[90vw] px-4 py-2.5 rounded-xl text-xs font-bold shadow-2xl border ${
      type === 'success'
        ? 'bg-emerald-500/95 text-white border-emerald-300'
        : 'bg-rose-600/95 text-white border-rose-300'
    }`;
    toast.textContent = message;
    toast.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => toast.classList.add('hidden'), 4500);
  }

  rerenderAnalysisViews() {
    if (this.currentView === 'list') {
      renderList(this);
    } else if (this.currentView === 'detail' && this.selectedSongId) {
      if (this.songs.some(song => song.id === this.selectedSongId)) renderDetail(this);
    }
    if (!document.getElementById('song-detail-modal')?.classList.contains('hidden')) {
      renderSongDetailModal(this);
    }
    if (!document.getElementById('vocal-range-modal')?.classList.contains('hidden')) {
      renderVocalRangeModal(this);
    }
  }

  async syncWithCloud() {
    if (!this.cloud.enabled || !this.cloud.user) return;

    await this.cloud.syncWithCloud({
      songs: this.songs,
      tombstones: this.tombstones,
      idb: this.idb,
      onCloudSongs: async (mergedSongs, mergedTombstones) => {
        const migratedSongs = migrateStoredSongs(mergedSongs);
        for (const song of migratedSongs) {
          await this.idb.put(song);
        }
        this.songs = mergedSongs;
        this.tombstones = mergedTombstones || {};
        this.rebuildSongMetaCache();
        if (this.currentView === 'detail') {
          if (this.songs.some(song => song.id === this.selectedSongId)) renderDetail(this);
          else this.navigate('list', null, false);
        } else renderList(this);
      },
      onCloudChange: async (cloudSongs, cloudTombstones) => {
        // Reconcile live updates with edits made locally since the last snapshot.
        const merged = mergeSongStates({
          songs: this.songs, tombstones: this.tombstones, cloudSongs, cloudTombstones
        });
        this.songs = merged.songs;
        this.tombstones = merged.tombstones;
        await this.idb.saveAll(this.songs);
        await this.idb.saveTombstones(this.tombstones);
        this.rebuildSongMetaCache();
        if (this.currentView === 'detail') {
          if (this.songs.some(song => song.id === this.selectedSongId)) renderDetail(this);
          else this.navigate('list', null, false);
        } else renderList(this);
      },
      getLocalState: () => ({ songs: this.songs, tombstones: this.tombstones })
    });
  }

  async pushToCloud() {
    const state = { songs: this.songs.map(song => ({ ...song })), tombstones: { ...this.tombstones } };
    if (this.firebaseReady && !this.cloudReady) {
      this.pendingCloudState = state;
      await this.firebaseReady;
      return;
    }
    await this.pushStateToCloud(state);
  }

  async pushStateToCloud(state) {
    if (!this.cloudReady && this.firebaseReady) await this.firebaseReady;
    const merged = await this.cloud.pushToCloud(state.songs, state.tombstones);
    if (merged) {
      this.songs = merged.songs;
      this.tombstones = merged.tombstones;
      await this.idb.saveAll(this.songs);
      await this.idb.saveTombstones(this.tombstones);
      this.rebuildSongMetaCache();
    }
  }

  navigate(viewName, param = null, pushState = true) {
    if (viewName !== 'form') this.returnToVocalRange = false;
    const normalizedParam = param ?? null;
    this.closeGacha(true);
    this.closeDeleteModal(true);
    this.closeVocalRangeModal(true);

    if (pushState) {
      const currentState = history.state;
      const isSameState =
        currentState &&
        currentState.view === viewName &&
        (currentState.param ?? null) === normalizedParam &&
        !currentState.modal;

      if (!isSameState) {
        const nextState = {
          view: viewName,
          param: normalizedParam,
          fromView: currentState ? (currentState.view ?? null) : null,
          fromParam: currentState ? (currentState.param ?? null) : null
        };
        if (currentState && currentState.modal) {
          history.replaceState(nextState, '');
        } else {
          history.pushState(nextState, '');
        }
      }
    }

    this.currentView = viewName;
    ['list', 'detail', 'form'].forEach(v => {
      const el = document.getElementById(`view-${v}`);
      if (el) el.classList.add('hidden');
    });

    const target = document.getElementById(`view-${viewName}`);
    if (target) target.classList.remove('hidden');

    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (viewName === 'detail' && normalizedParam) {
      this.selectedSongId = normalizedParam;
      renderDetail(this);
    } else if (viewName === 'list') {
      // 一覧状態をそのまま維持して再描画
      renderList(this);
    } else if (viewName === 'form' && !pushState) {
      if (normalizedParam) {
        this.selectedSongId = normalizedParam;
        this.setupEditForm(normalizedParam);
      } else {
        this.setupAddForm();
      }
    }
  }

  goToList() {
    const currentState = history.state;
    if (currentState && !currentState.modal && currentState.view === 'list') {
      this.navigate('list', null, false);
      return;
    }

    if (currentState && !currentState.modal && currentState.view === 'detail' && currentState.fromView === 'list') {
      history.back();
      return;
    }

    history.replaceState({ view: 'list', param: null }, '');
    this.navigate('list', null, false);
  }

  getStatusBadge(status) {
    return getStatusDefinition(status);
  }

  formatKeyVal(val) {
    return formatKeyVal(val);
  }

  escapeHtml(str) {
    return escapeHtml(str);
  }

  handleSearch(query) {
    this.searchQuery = query.trim().toLowerCase();
    const clearBtn = document.getElementById('clear-search-btn');
    if (this.searchQuery.length > 0) {
      clearBtn.classList.remove('hidden');
    } else {
      clearBtn.classList.add('hidden');
    }
    renderList(this);
  }

  clearSearch() {
    document.getElementById('search-input').value = '';
    this.handleSearch('');
  }

  toggleIndexAccordion() {
    const acc = document.getElementById('index-accordion');
    acc.classList.toggle('hidden');
  }

  setIndexType(type) {
    this.indexType = type;
    const btnTitle = document.getElementById('idx-mode-title');
    const btnArtist = document.getElementById('idx-mode-artist');

    if (type === 'artist') {
      btnArtist.className = "px-2 py-0.5 rounded bg-indigo-600 text-white transition-all";
      btnTitle.className = "px-2 py-0.5 rounded text-slate-400 hover:text-white transition-all";
    } else {
      btnTitle.className = "px-2 py-0.5 rounded bg-indigo-600 text-white transition-all";
      btnArtist.className = "px-2 py-0.5 rounded text-slate-400 hover:text-white transition-all";
    }

    updateActiveIndexLabel(this);
    renderList(this);
  }

  toggleStatusFilter(status) {
    if (this.filterStatus.has(status)) {
      this.filterStatus.delete(status);
    } else {
      this.filterStatus.add(status);
    }
    updateFilterUI(this);
    renderList(this);
  }

  toggleGyouFilter(gyou) {
    if (this.filterGyou.has(gyou)) {
      this.filterGyou.delete(gyou);
    } else {
      this.filterGyou.add(gyou);
    }
    updateFilterUI(this);
    renderList(this);
  }

  toggleWantToSingFilter() {
    this.filterWantToSing = !this.filterWantToSing;
    updateFilterUI(this);
    renderList(this);
  }

  toggleFindKeyFilter() {
    this.filterFindKey = !this.filterFindKey;
    updateFilterUI(this);
    renderList(this);
  }

  resetAllFilters() {
    this.filterStatus.clear();
    this.filterGyou.clear();
    this.filterWantToSing = false;
    this.filterFindKey = false;
    this.filterArtist = null;
    updateFilterUI(this);
    renderList(this);
  }

  filterByArtist(artistName) {
    if (!artistName) return;
    this.filterArtist = artistName.trim();
    this.searchQuery = '';
    const searchInput = document.getElementById('search-input');
    if (searchInput) searchInput.value = '';
    this.filterStatus.clear();
    this.filterGyou.clear();
    this.filterWantToSing = false;
    this.filterFindKey = false;
    this.sortBy = 'artist';
    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) sortSelect.value = 'artist';
    updateFilterUI(this);
    this.navigate('list', null, true);
  }

  clearArtistFilter() {
    this.filterArtist = null;
    renderList(this);
  }

  handleSortChange(value) {
    this.sortBy = value;
    renderList(this);
  }

  getFilteredAndSortedSongs() {
    let result = [...this.songs];

    // キーワード検索（読み仮名も対象）
    if (this.searchQuery) {
      const query = normalizeSearchText(this.searchQuery);
      result = result.filter(song => [song.title, song.titleReading, song.artist, song.artistReading].some(value =>
        (value || '').toLowerCase().includes(this.searchQuery) || normalizeSearchText(value).includes(query)
      ));
    }

    // アーティスト名の完全一致絞り込み
    if (this.filterArtist) {
      result = result.filter(song => (song.artist || '').trim() === this.filterArtist);
    }

    // 歌唱状態 (⭕️・△・?) OR条件
    if (this.filterStatus.size > 0) {
      result = result.filter(song => {
        if (!song.keys || song.keys.length === 0) return false;
        return song.keys.some(k => this.filterStatus.has(k.status));
      });
    }

    // 五十音 OR条件 (事前計算した行を使用)
    if (this.filterGyou.size > 0) {
      result = result.filter(song => {
        if (this.indexType === 'artist') {
          const hasArtist =
            (song.artist && song.artist.trim()) ||
            (song.artistReading && song.artistReading.trim());
          if (!hasArtist) return false;
          return this.filterGyou.has(this.getSongMeta(song).artistGyou);
        }
        return this.filterGyou.has(this.getSongMeta(song).titleGyou);
      });
    }

    // 「後で歌う」 (AND)
    if (this.filterWantToSing) {
      result = result.filter(song => song.wantToSing === true);
    }

    // 「キーを探したい」 (AND)
    if (this.filterFindKey) {
      result = result.filter(song => song.findKey === true);
    }

    // ソート（事前計算した五十音キーを使用）
    result.sort((a, b) => {
      if (this.sortBy === 'artist') {
        const keyA = this.getSongMeta(a).artistKey;
        const keyB = this.getSongMeta(b).artistKey;

        if (!keyA && !keyB) return 0;
        if (!keyA) return 1;
        if (!keyB) return -1;

        const cmp = keyA.localeCompare(keyB);
        if (cmp !== 0) return cmp;

        // 同じ読みなら元の名前で安定して並べる
        const artistCmp = (a.artist || '').localeCompare(b.artist || '', 'ja');
        if (artistCmp !== 0) return artistCmp;
        const titleCmp = this.getSongMeta(a).titleKey.localeCompare(this.getSongMeta(b).titleKey);
        return titleCmp || (a.title || '').localeCompare(b.title || '', 'ja');
      } else {
        const keyA = this.getSongMeta(a).titleKey;
        const keyB = this.getSongMeta(b).titleKey;

        const cmp = keyA.localeCompare(keyB);
        if (cmp !== 0) return cmp;

        // 同じ読みなら曲名で並べる
        return (a.title || '').localeCompare(b.title || '', 'ja');
      }
    });

    return result;
  }

  renderList() {
    renderList(this);
  }

  async setSongBaseline(songId, value) {
    const song = this.songs.find(item => item.id === songId);
    if (!song) return;
    song.isBaseline = Boolean(value);
    song.updatedAt = Date.now();
    await this.idb.put(song);
    await this.pushToCloud();
    renderDetail(this);
    if (!document.getElementById('vocal-range-modal')?.classList.contains('hidden')) renderVocalRangeModal(this);
  }

  renderDetail() {
    renderDetail(this);
  }

  async toggleDetailWantToSing() {
    const song = this.songs.find(s => s.id === this.selectedSongId);
    if (!song) return;

    song.wantToSing = !song.wantToSing;
    song.updatedAt = Date.now();

    await this.idb.put(song);
    await this.pushToCloud();

    renderDetailWantToSingBtn(song.wantToSing);
  }

  openVocalRangeModal() {
    if (!history.state || history.state.modal !== 'vocalRange') {
      history.pushState({ view: this.currentView, param: this.selectedSongId, modal: 'vocalRange' }, '');
    }
    const modalEl = document.getElementById('vocal-range-modal');
    if (modalEl) modalEl.classList.remove('hidden');
    renderVocalRangeModal(this);
  }

  openVocalEntryEdit(songId) {
    if (!this.setupEditForm(songId)) return;
    this.returnToVocalRange = true;
    this.navigate('form', songId);
  }

  restoreVocalRangeAfterEdit(force = false) {
    if (!this.returnToVocalRange && !force) return;
    this.returnToVocalRange = false;
    history.replaceState({ view: this.currentView, param: this.selectedSongId, modal: 'vocalRange' }, '');
    const modalEl = document.getElementById('vocal-range-modal');
    if (modalEl) modalEl.classList.remove('hidden');
    renderVocalRangeModal(this);
  }

  closeVocalRangeModal(fromPopState = false) {
    this.closeVocalAnalysisModal(true);
    this.closeSongDetailModal(true);
    const modalEl = document.getElementById('vocal-range-modal');
    if (modalEl && !modalEl.classList.contains('hidden')) {
      modalEl.classList.add('hidden');
      if (!fromPopState && history.state && history.state.modal === 'vocalRange') {
        history.back();
      }
    }
  }

  openVocalAnalysisModal() {
    this.vocalAnalysisSelected = { kind: 'low', midi: null };
    this.vocalAnalysisScroll = { low: 0, high: 0 };
    if (!history.state || history.state.modal !== 'vocalAnalysis') {
      history.pushState({ view: this.currentView, param: this.selectedSongId, modal: 'vocalAnalysis' }, '');
    }
    const modalEl = document.getElementById('vocal-analysis-modal');
    if (modalEl) modalEl.classList.remove('hidden');
    renderVocalAnalysisModal(this);
  }

  closeVocalAnalysisModal(fromPopState = false) {
    this.closeSongDetailModal(true);
    const modalEl = document.getElementById('vocal-analysis-modal');
    if (modalEl && !modalEl.classList.contains('hidden')) {
      modalEl.classList.add('hidden');
      if (!fromPopState && history.state && history.state.modal === 'vocalAnalysis') {
        history.back();
      }
    }
    this.vocalAnalysisSelected = { kind: 'low', midi: null };
  }

  selectVocalAnalysisKind(kind) {
    if (kind !== 'low' && kind !== 'high') return;
    const current = this.vocalAnalysisSelected || { kind: 'low', midi: null };
    this.vocalAnalysisSelected = { kind, midi: current.kind === kind ? current.midi : null };
    renderVocalAnalysisModal(this);
  }

  selectVocalAnalysisBar(kind, midi) {
    if (kind !== 'low' && kind !== 'high') return;
    const value = Number(midi);
    if (!Number.isFinite(value)) return;

    const current = this.vocalAnalysisSelected?.kind === kind ? this.vocalAnalysisSelected.midi : null;
    const next = current === value ? null : value;
    this.vocalAnalysisSelected = { kind, midi: next };

    renderVocalAnalysisModal(this);
  }

  setupAnalysisSongDraft(song) {
    if (!song) return;
    this.analysisSongDetailId = song.id;
    this.analysisRangeDraft = {
      low: song.range && song.range.low ? song.range.low : null,
      high: this.maxRangeNote(song.range && song.range.high, song.range && song.range.falsetto)
    };
    this.analysisEstimatedDraft = song.range && song.range.estimated === true;
    this.analysisBaselineDraft = song.isBaseline === true;
    this.analysisKeyDraft = Array.isArray(song.keys)
      ? song.keys.map(k => ({
          ...k,
          value: Number.isFinite(Number(k.value)) ? Math.trunc(Number(k.value)) : 0,
          octaveDown: Boolean(k.octaveDown)
        }))
      : [];
  }

  openAnalysisSongDetail(songId) {
    const song = this.songs.find(item => item.id === songId);
    if (!song) return;
    this.setupAnalysisSongDraft(song);
    if (!history.state || history.state.modal !== 'analysisSongDetail') {
      history.pushState({
        view: this.currentView,
        param: this.selectedSongId,
        modal: 'analysisSongDetail',
        songId,
        parentModal: history.state ? history.state.modal || null : null
      }, '');
    }
    const modalEl = document.getElementById('song-detail-modal');
    if (modalEl) modalEl.classList.remove('hidden');
    renderSongDetailModal(this);
  }

  closeSongDetailModal(fromPopState = false) {
    const modalEl = document.getElementById('song-detail-modal');
    if (modalEl && !modalEl.classList.contains('hidden')) {
      modalEl.classList.add('hidden');
      if (!fromPopState && history.state && history.state.modal === 'analysisSongDetail') {
        history.back();
      }
    }
    this.analysisSongDetailId = null;
    this.analysisRangeDraft = { low: null, high: null, falsetto: null };
    this.analysisEstimatedDraft = false;
    this.analysisKeyDraft = [];
    this.analysisBaselineDraft = false;
  }

  setAnalysisRangeField(field, value) {
    if (!['low', 'high'].includes(field)) return;
    this.analysisRangeDraft[field] = value || null;
    renderSongDetailModal(this);
  }

  shiftAnalysisRange(field, delta) {
    if (!['low', 'high'].includes(field)) return;
    const current = this.analysisRangeDraft[field];
    const midi = noteToMidi(current);
    if (midi === null) return;
    const nextNote = midiToNote(midi + Number(delta));
    if (!nextNote) return;
    this.analysisRangeDraft[field] = nextNote;
    renderSongDetailModal(this);
  }

  shiftAnalysisDraftKey(index, delta) {
    const keys = this.analysisKeyDraft;
    if (!Array.isArray(keys) || !keys[index]) return;
    const current = parseInt(keys[index].value, 10) || 0;
    const step = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0;
    keys[index].value = Math.min(7, Math.max(-7, current + step));
    renderSongDetailModal(this);
  }

  toggleAnalysisDraftKeyOctave(index) {
    const keys = this.analysisKeyDraft;
    if (!Array.isArray(keys) || !keys[index]) return;
    keys[index].octaveDown = !keys[index].octaveDown;
    renderSongDetailModal(this);
  }

  async saveAnalysisSongRange() {
    const song = this.songs.find(item => item.id === this.analysisSongDetailId);
    if (!song) return;

    const low = this.analysisRangeDraft.low || null;
    const high = this.analysisRangeDraft.high || null;
    if (low && high && noteToMidi(low) > noteToMidi(high)) {
      alert('最低音は最高音以下にしてください。');
      return;
    }
    song.range = {
      low,
      high,
      falsetto: null,
      estimated: this.analysisEstimatedDraft === true
    };
    song.isBaseline = this.analysisBaselineDraft === true;
    if (Array.isArray(song.keys) || (Array.isArray(this.analysisKeyDraft) && this.analysisKeyDraft.length > 0)) {
      song.keys = (this.analysisKeyDraft || []).map(k => ({
        ...k,
        value: Math.min(7, Math.max(-7, parseInt(k.value, 10) || 0)),
        octaveDown: Boolean(k.octaveDown)
      }));
    }
    song.updatedAt = Date.now();

    await this.idb.put(song);
    await this.pushToCloud();

    renderSongDetailModal(this);
    renderVocalAnalysisModal(this);
    renderVocalRangeModal(this);
    if (this.currentView === 'detail' && this.selectedSongId === song.id) {
      renderDetail(this);
    }
  }

  maxRangeNote(first, second) {
    const a = noteToMidi(first);
    const b = noteToMidi(second);
    if (a === null) return b === null ? null : second;
    if (b === null) return first;
    return a >= b ? first : second;
  }

  toggleReadingAccordion() {
    const acc = document.getElementById('reading-accordion');
    const label = document.getElementById('reading-toggle-label');
    if (!acc) return;
    if (acc.classList.contains('hidden')) {
      acc.classList.remove('hidden');
      if (label) label.textContent = '読みを設定する ▲';
    } else {
      acc.classList.add('hidden');
      if (label) label.textContent = '読みを設定する ▼';
    }
  }

  toggleRangeAccordion() {
    const acc = document.getElementById('range-accordion');
    const label = document.getElementById('range-toggle-label');
    if (!acc) return;
    if (acc.classList.contains('hidden')) {
      acc.classList.remove('hidden');
      if (label) label.textContent = '原曲音域を設定する ▲';
    } else {
      acc.classList.add('hidden');
      if (label) label.textContent = '原曲音域を設定する ▼';
    }
  }

  setupAddForm() {
    document.getElementById('form-header-title').innerHTML = `<i class="fa-solid fa-plus-circle text-indigo-400 mr-2"></i> 楽曲の追加`;
    document.getElementById('form-song-id').value = '';
    document.getElementById('form-title').value = '';
    document.getElementById('form-artist').value = '';
    document.getElementById('form-title-reading').value = '';
    document.getElementById('form-artist-reading').value = '';
    document.getElementById('form-memo').value = '';
    document.getElementById('form-score').value = '';
    document.getElementById('form-yt-input').value = '';

    const acc = document.getElementById('reading-accordion');
    if (acc) acc.classList.add('hidden');
    const label = document.getElementById('reading-toggle-label');
    if (label) label.textContent = '読みを設定する ▼';

    const rangeAcc = document.getElementById('range-accordion');
    if (rangeAcc) rangeAcc.classList.add('hidden');
    const rangeLabel = document.getElementById('range-toggle-label');
    if (rangeLabel) rangeLabel.textContent = '原曲音域を設定する ▼';

    this.formKeys = [{ value: 0, status: 'verified', memo: '', octaveDown: false }];
    this.formIsBaseline = false;
    const baselineInput = document.getElementById('form-is-baseline');
    if (baselineInput) baselineInput.checked = false;
    this.formYouTube = [];
    this.formFindKey = false;
    this.formRange = { low: null, high: null, falsetto: null, estimated: false };
    renderFormKeys(this);
    renderFormRange(this);
    renderFormYouTube(this);
    renderFormFindKey(this);
  }

  setupEditForm(songId) {
    const song = this.songs.find(s => s.id === (songId || this.selectedSongId));
    if (!song) return false;

    document.getElementById('form-header-title').innerHTML = `<i class="fa-solid fa-pen-to-square text-indigo-400 mr-2"></i> 楽曲の編集`;
    document.getElementById('form-song-id').value = song.id;
    document.getElementById('form-title').value = song.title;
    document.getElementById('form-artist').value = song.artist || '';
    document.getElementById('form-title-reading').value = song.titleReading || '';
    document.getElementById('form-artist-reading').value = song.artistReading || '';
    document.getElementById('form-memo').value = song.memo || '';
    document.getElementById('form-score').value = song.score ?? '';
    document.getElementById('form-yt-input').value = '';

    const acc = document.getElementById('reading-accordion');
    const label = document.getElementById('reading-toggle-label');
    if (acc) {
      if (song.titleReading || song.artistReading) {
        acc.classList.remove('hidden');
        if (label) label.textContent = '読みを設定する ▲';
      } else {
        acc.classList.add('hidden');
        if (label) label.textContent = '読みを設定する ▼';
      }
    }

    this.formKeys = Array.isArray(song.keys)
      ? JSON.parse(JSON.stringify(song.keys)).map(k => ({ ...k, octaveDown: Boolean(k.octaveDown) }))
      : [];
    this.formIsBaseline = song.isBaseline === true;
    const baselineInput = document.getElementById('form-is-baseline');
    if (baselineInput) baselineInput.checked = this.formIsBaseline;
    this.formYouTube = song.youtube ? JSON.parse(JSON.stringify(song.youtube)) : [];
    this.formFindKey = song.findKey || false;
    this.formRange = song.range && typeof song.range === 'object'
      ? {
          low: song.range.low || null,
          high: this.maxRangeNote(song.range.high, song.range.falsetto),
          estimated: song.range.estimated === true
        }
      : { low: null, high: null, estimated: false };

    const rangeAcc = document.getElementById('range-accordion');
    const rangeLabel = document.getElementById('range-toggle-label');
    const hasRange = !!(this.formRange.low || this.formRange.high || this.formRange.falsetto);
    if (rangeAcc) {
      if (hasRange) {
        rangeAcc.classList.remove('hidden');
        if (rangeLabel) rangeLabel.textContent = '原曲音域を設定する ▲';
      } else {
        rangeAcc.classList.add('hidden');
        if (rangeLabel) rangeLabel.textContent = '原曲音域を設定する ▼';
      }
    }

    renderFormKeys(this);
    renderFormRange(this);
    renderFormYouTube(this);
    renderFormFindKey(this);
    return true;
  }

  openAddForm() {
    this.returnToVocalRange = false;
    this.selectedSongId = null;
    this.setupAddForm();
    this.navigate('form', null);
  }

  openEditForm() {
    if (this.setupEditForm(this.selectedSongId)) {
      this.navigate('form', this.selectedSongId);
    }
  }

  cancelForm() {
    if (this.currentView !== 'form') return;
    if (this.returnToVocalRange) {
      const songId = this.selectedSongId;
      this.navigate('detail', songId, false);
      this.restoreVocalRangeAfterEdit(true);
      return;
    }
    const currentState = history.state;

    if (this.selectedSongId) {
      const songId = this.selectedSongId;
      if (currentState && currentState.view === 'form') {
        history.back();
      } else {
        history.replaceState({ view: 'detail', param: songId }, '');
        this.navigate('detail', songId, false);
      }
      return;
    }

    if (currentState && currentState.view === 'form' && currentState.fromView === 'list') {
      history.back();
      return;
    }

    if (currentState && currentState.view === 'form' && currentState.fromView === 'detail' && currentState.fromParam) {
      history.back();
      return;
    }

    history.replaceState({ view: 'list', param: null }, '');
    this.navigate('list', null, false);
  }

  toggleFormFindKey() {
    this.formFindKey = !this.formFindKey;
    renderFormFindKey(this);
  }

  updateFormKeyValue(index, delta) {
    let current = parseInt(this.formKeys[index].value, 10) || 0;
    current = Math.min(7, Math.max(-7, current + delta));
    this.formKeys[index].value = current;
    renderFormKeys(this);
  }

  setFormKeyValueDirect(index, val) {
    let num = parseInt(val, 10);
    if (isNaN(num)) num = 0;
    num = Math.min(7, Math.max(-7, num));
    this.formKeys[index].value = num;
    renderFormKeys(this);
  }

  setFormKeyStatus(index, status) {
    this.formKeys[index].status = status;
    renderFormKeys(this);
  }

  toggleFormKeyOctave(index) {
    if (index < 0 || index >= this.formKeys.length) return;
    this.formKeys[index].octaveDown = !this.formKeys[index].octaveDown;
    renderFormKeys(this);
  }

  setFormKeyMemo(index, memo) {
    this.formKeys[index].memo = memo;
  }

  addKeyToForm() {
    this.formKeys.push({ value: 0, status: 'verified', memo: '', octaveDown: false });
    renderFormKeys(this);
  }

  removeKeyFromForm(index) {
    if (index < 0 || index >= this.formKeys.length) return;
    this.formKeys.splice(index, 1);
    renderFormKeys(this);
  }

  isValidVideoUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  detectVideoService(url) {
    if (/nicovideo\.jp|nico\.ms/i.test(url)) return 'nicovideo';
    return 'youtube';
  }

  addVideoUrlFromInput() {
    const input = document.getElementById('form-yt-input');
    const url = input.value.trim();
    if (!url) return false;

    if (!this.isValidVideoUrl(url)) {
      alert('http:// または https:// で始まるURLを入力してください。');
      return false;
    }

    const service = this.detectVideoService(url);
    const serviceName = service === 'nicovideo' ? 'ニコニコ' : 'YouTube';

    this.formYouTube.push({
      service: service,
      url: url,
      title: `${serviceName} 参考歌唱 (${this.formYouTube.reduce((max, item) => {
        const match = String(item.title || '').match(/\((\d+)\)$/);
        return match ? Math.max(max, Number(match[1])) : max;
      }, 0) + 1})`
    });

    input.value = '';
    renderFormYouTube(this);
    return true;
  }

  removeFormYouTube(index) {
    this.formYouTube.splice(index, 1);
    renderFormYouTube(this);
  }

  async saveSong(e) {
    e.preventDefault();
    const idInput = document.getElementById('form-song-id').value;
    const titleInput = document.getElementById('form-title').value.trim();
    const artistInput = document.getElementById('form-artist').value.trim();
    const titleReadingInput = document.getElementById('form-title-reading').value.trim();
    const artistReadingInput = document.getElementById('form-artist-reading').value.trim();
    const memoInput = document.getElementById('form-memo').value.trim();
    const scoreRaw = document.getElementById('form-score').value.trim();
    const scoreInput = scoreRaw === '' ? null : Number(scoreRaw);
    if (scoreInput !== null && (!Number.isFinite(scoreInput) || scoreInput < 0 || scoreInput > 100)) { alert('最高得点は0〜100で入力してください。'); return; }
    const rangeLowValue = document.getElementById('form-range-low')?.value || null;
    const rangeHighValue = document.getElementById('form-range-high')?.value || null;
    const formRange = {
      low: rangeLowValue,
      high: rangeHighValue,
      falsetto: null,
      estimated: document.getElementById('form-range-estimated')?.checked === true
    };
    if (formRange.low && formRange.high && noteToMidi(formRange.low) > noteToMidi(formRange.high)) {
      alert('最低音は最高音以下にしてください。');
      return;
    }
    const formKeys = this.formKeys.map(k => ({
      ...k,
      octaveDown: Boolean(k.octaveDown)
    }));

    if (!titleInput) return;

    const pendingVideoUrl = document.getElementById('form-yt-input').value.trim();
    if (pendingVideoUrl && !this.addVideoUrlFromInput()) return;

    let targetId = idInput;

    if (idInput) {
      const songIndex = this.songs.findIndex(s => s.id === idInput);
      if (songIndex !== -1) {
        this.songs[songIndex] = {
          ...this.songs[songIndex],
          title: titleInput,
          artist: artistInput,
          titleReading: titleReadingInput,
          artistReading: artistReadingInput,
          keys: formKeys,
          isBaseline: document.getElementById('form-is-baseline')?.checked === true,
          range: formRange,
          memo: memoInput,
          score: scoreInput,
          youtube: this.formYouTube,
          findKey: this.formFindKey,
          updatedAt: Date.now()
        };
        this.cacheSongMeta(this.songs[songIndex]);
        await this.idb.put(this.songs[songIndex]);
      }
    } else {
      targetId = 'song-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
      const newSong = {
        id: targetId,
        title: titleInput,
        artist: artistInput,
        titleReading: titleReadingInput,
        artistReading: artistReadingInput,
        keys: formKeys,
        isBaseline: document.getElementById('form-is-baseline')?.checked === true,
        range: formRange,
        memo: memoInput,
        score: scoreInput,
        youtube: this.formYouTube,
        wantToSing: false,
        findKey: this.formFindKey,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      this.songs.unshift(newSong);
      this.cacheSongMeta(newSong);
      await this.idb.put(newSong);
    }

    this.selectedSongId = targetId;
    await this.pushToCloud();

    if (this.returnToVocalRange) {
      this.navigate('detail', targetId, false);
      this.restoreVocalRangeAfterEdit(true);
      return;
    }

    const currentState = history.state;
    if (idInput && currentState && currentState.view === 'form' && currentState.param === targetId) {
      history.back();
    } else {
      const nextState = {
        view: 'detail',
        param: targetId,
        fromView: currentState ? (currentState.fromView ?? null) : null,
        fromParam: currentState ? (currentState.fromParam ?? null) : null
      };
      history.replaceState(nextState, '');
      this.navigate('detail', targetId, false);
    }
  }

  confirmDeleteSong() {
    if (!this.selectedSongId) return;
    this.songToDeleteId = this.selectedSongId;
    if (!history.state || history.state.modal !== 'delete') {
      history.pushState({ view: this.currentView, param: this.selectedSongId, modal: 'delete' }, '');
    }
    document.getElementById('delete-modal').classList.remove('hidden');
  }

  closeDeleteModal(fromPopState = false) {
    const modalEl = document.getElementById('delete-modal');
    if (modalEl && !modalEl.classList.contains('hidden')) {
      modalEl.classList.add('hidden');
      if (!fromPopState && history.state && history.state.modal === 'delete') {
        history.back();
      }
    }
    this.songToDeleteId = null;
  }

  async executeDeleteSong() {
    if (!this.songToDeleteId) return;
    const deletedId = this.songToDeleteId;
    const hasDeleteModalHistory = !!(history.state && history.state.modal === 'delete');

    this.songs = this.songs.filter(s => s.id !== deletedId);
    this.songMetaCache.delete(deletedId);
    this.tombstones[deletedId] = Date.now();
    await this.idb.delete(deletedId);
    await this.idb.saveTombstones(this.tombstones);
    await this.pushToCloud();

    this.songToDeleteId = null;
    this.selectedSongId = null;
    if (hasDeleteModalHistory) {
      history.back();
    } else {
      history.replaceState({ view: 'list', param: null }, '');
      this.navigate('list', null, false);
    }
  }

  openGacha() {
    if (this.songs.length === 0) {
      alert('登録されている楽曲がありません。');
      return;
    }
    if (!history.state || history.state.modal !== 'gacha') {
      history.pushState({ view: this.currentView, param: this.selectedSongId, modal: 'gacha' }, '');
    }
    document.getElementById('gacha-modal').classList.remove('hidden');
    document.querySelector('[data-action="spin-gacha"]').textContent = 'この条件で抽選する';
  }

  closeGacha(fromPopState = false) {
    const modalEl = document.getElementById('gacha-modal');
    if (modalEl && !modalEl.classList.contains('hidden')) {
      modalEl.classList.add('hidden');
      if (!fromPopState && history.state && history.state.modal === 'gacha') {
        history.back();
      }
    }
  }

  spinGacha() {
    if (this.songs.length === 0) return;

    document.querySelector('[data-action="spin-gacha"]').textContent = 'もう一度引く';
    const iconEl = document.getElementById('gacha-icon');
    iconEl.classList.add('animate-spin-gacha');

    setTimeout(() => {
      iconEl.classList.remove('animate-spin-gacha');
    }, 600);

    const randomIndex = Math.floor(Math.random() * this.songs.length);
    const song = this.songs[randomIndex];
    this.gachaSelectedSongId = song.id;

    document.getElementById('gacha-song-title').textContent = song.title;
    document.getElementById('gacha-song-artist').textContent = song.artist ? `アーティスト: ${song.artist}` : '';

    const keysDisplay = document.getElementById('gacha-keys-display');
    if (song.keys && song.keys.length > 0) {
      keysDisplay.innerHTML = song.keys.map(k => {
        const st = getStatusDefinition(k.status);
        return `
          <div class="px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 flex items-center space-x-1">
            <span class="text-base font-bold text-white">${formatKeyVal(k.value)}</span>
            <span class="text-xs font-bold ${st.textClass}">${st.symbol}</span>
            ${k.memo ? `<span class="text-[10px] text-slate-400 border-l border-slate-700 pl-1 ml-0.5">${escapeHtml(k.memo)}</span>` : ''}
            ${k.octaveDown ? '<span class="text-[10px] font-bold text-amber-300">オク下</span>' : ''}
          </div>
        `;
      }).join(' ');
    } else {
      keysDisplay.innerHTML = `<span class="text-xs text-slate-500">キー未登録</span>`;
    }

    const memoEl = document.getElementById('gacha-song-memo');
    memoEl.textContent = song.memo ? `「${song.memo}」` : '（メモはありません）';
  }

  viewGachaSongDetail() {
    if (!this.gachaSelectedSongId) return;
    const songId = this.gachaSelectedSongId;
    const currentState = history.state;
    history.replaceState({
      view: 'detail',
      param: songId,
      fromView: currentState ? (currentState.view ?? null) : null,
      fromParam: currentState ? (currentState.param ?? null) : null
    }, '');
    document.getElementById('gacha-modal').classList.add('hidden');
    this.navigate('detail', songId, false);
  }
}

let app;
window.addEventListener('DOMContentLoaded', () => {
  app = new KaraokeKeyApp();
  app.ready = app.init();
});

// DevTools helper for promoting the current browser's IndexedDB state to the
// shared Firestore document (for example, when seeding the canonical dataset).
window.syncLocalToCloud = async () => {
  if (!app) throw new Error('アプリがまだ起動していません。');
  await app.ready;
  await app.firebaseReady;
  if (!app.cloud.enabled) throw new Error('Firestoreに接続できません。');

  const songs = await app.idb.getAll();
  const tombstones = await app.idb.getTombstones();
  await app.cloud.pushToCloud(songs, tombstones);
  app.songs = songs;
  app.tombstones = tombstones;
  app.rebuildSongMetaCache();
  if (app.currentView === 'detail' && app.songs.some(song => song.id === app.selectedSongId)) {
    renderDetail(app);
  } else {
    renderList(app);
  }
  return { songs: songs.length, path: 'appData/karaoke' };
};
