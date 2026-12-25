import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSearchText, getInitialGyou } from '../js/kana.js';
import {
  analyzeUserVocalRange,
  suggestKeyVariantsForSong,
  noteToMidi,
  midiToNote,
  calcShiftedRange,
  hasRegisteredRange,
  partitionSongsByRangeRegistration,
  partitionSongsByBaselineRegistration,
  classifyMyRangeFit,
  normalizeMyRange,
  DEFAULT_MY_RANGE,
  isEstimatedRange
} from '../js/vocalRange.js';
import {
  renderUnregisteredSongs,
  renderSongDetailModal,
  renderAnalysisQueue,
  renderAnalysisRequestPanel
} from '../js/ui.js';
import {
  mergeSongStates,
  CloudSync,
  buildAnalysisRequestRecord,
  findMatchingAnalysisRequest,
  mergeActiveAnalysisRequests
} from '../js/storage.js';
import { INITIAL_SONGS_DATA } from '../data/initialSongs.js';

test('search normalization matches hiragana and whitespace variants', () => {
  assert.equal(normalizeSearchText('しゃるる'), normalizeSearchText('シャ ルル'));
  assert.equal(normalizeSearchText('あいことば'), normalizeSearchText('アイ コトバ'));
});

test('kanji artist initials are assigned to their gojuon rows', () => {
  const expected = new Map([
    ['米津玄師', 'や'], ['伊東歌詞太郎', 'あ'], ['針原翼', 'は'], ['柊マグネタイト', 'は'],
    ['雄之助', 'や'], ['常闇トワ', 'た'], ['蝶々P', 'た'], ['優里', 'や'],
    ['和田たけあき', 'わ'], ['日向電工', 'は'], ['石風呂', 'あ'], ['清水コウ', 'さ'],
    ['一二三', 'は'], ['亜沙', 'あ'], ['天月', 'あ'], ['大漠波新', 'た'],
    ['獅子志司', 'さ'], ['原口沙輔', 'は'], ['想太', 'さ']
  ]);
  for (const [artist, row] of expected) assert.equal(getInitialGyou(artist), row, artist);
  assert.ok(INITIAL_SONGS_DATA.length > 0);
});

test('out of range shifted MIDI values produce safe, bounded histogram notes', () => {
  const result = analyzeUserVocalRange([{
    id: 'edge', title: 'edge', range: { low: 'low2A', high: 'low2C' },
    keys: [{ value: -7, status: 'verified', octaveDown: true }]
  }]);
  assert.ok(result.histograms.low.rows.every(row => row.note));
  assert.ok(result.histograms.high.rows.every(row => row.note));
  assert.ok(result.entries.every(entry => entry.lowMidi >= 21 && entry.highMidi <= 92));
});

test('cloud merge preserves latest local edits and tombstones', () => {
  const merged = mergeSongStates({
    songs: [{ id: 'same', title: 'local-new', updatedAt: 20 }],
    tombstones: { gone: 30 },
    cloudSongs: [{ id: 'same', title: 'cloud-old', updatedAt: 10 }, { id: 'gone', updatedAt: 5 }],
    cloudTombstones: {}
  });
  assert.equal(merged.songs.find(song => song.id === 'same').title, 'local-new');
  assert.equal(merged.songs.some(song => song.id === 'gone'), false);
});

test('cloud sync reads local state after the remote read completes', async () => {
  let finishRead;
  let synchronized;
  const cloud = new CloudSync({});
  cloud.enabled = true;
  cloud.user = { uid: 'user' };
  cloud.db = { collection: () => ({ doc: () => ({
    get: () => new Promise(resolve => { finishRead = resolve; }),
    set: async () => { throw new Error('existing cloud state must not be replaced during startup'); }
  }) }) };
  const saved = [];
  const local = { songs: [{ id: 'song', title: 'before', updatedAt: 1 }], tombstones: {} };
  const syncing = cloud.syncWithCloud({
    songs: local.songs,
    tombstones: {},
    getLocalState: () => local,
    idb: { saveAll: async songs => saved.push(...songs), saveTombstones: async () => {} },
    onCloudSongs: async songs => { synchronized = songs; }
  });
  local.songs = [{ id: 'song', title: 'after', updatedAt: 5 }];
  finishRead({ exists: true, data: () => ({ songs: [{ id: 'song', title: 'remote', updatedAt: 2 }] }) });
  await syncing;
  assert.equal(synchronized[0].title, 'remote');
});

test('push from a stale device preserves a newer status edit on another song', async () => {
  let cloudDoc = {
    songs: [
      { id: 'status-song', title: '歌', keys: [{ status: '?' }], updatedAt: 20 },
      { id: 'other-song', title: '別曲', updatedAt: 5 }
    ],
    deletedSongs: {}
  };
  const ref = {
    get: async () => ({ exists: true, data: () => cloudDoc }),
    set: async value => { cloudDoc = value; }
  };
  const cloud = new CloudSync({});
  cloud.enabled = true;
  cloud.user = { uid: 'user' };
  cloud.db = { collection: () => ({ doc: () => ref }) };

  await cloud.pushToCloud([
    { id: 'status-song', title: '歌', keys: [{ status: '⭕️' }], updatedAt: 10 },
    { id: 'other-song', title: '別曲', updatedAt: 30 }
  ]);

  assert.equal(cloudDoc.songs.find(song => song.id === 'status-song').keys[0].status, '?');
  assert.equal(cloudDoc.songs.find(song => song.id === 'other-song').updatedAt, 30);
});

test('reversed stored range is normalized for vocal analysis', () => {
  const result = analyzeUserVocalRange([{
    id: 'reversed', isBaseline: true, range: { low: 'hiG', high: 'mid1A' },
    keys: [{ value: 0, status: 'verified' }]
  }]);
  assert.ok(result.entries[0].lowMidi <= result.entries[0].highMidi);
});

test('suggestKeyVariantsForSong keeps mid1C floor and adjusts high ceiling dynamically', () => {
  const comfortableSong = { id: 'comfortable', range: { low: 'mid2F#', high: 'hiB' } };
  const comfortable = suggestKeyVariantsForSong(comfortableSong, null, { targetHighNote: 'hiC' });
  assert.equal(comfortable.lowKeep.key, 0);
  assert.equal(comfortable.lowKeep.lowNote, 'mid2F#');
  assert.equal(comfortable.lowKeep.highNote, 'hiB');
  assert.equal(comfortable.highFocus.key, 1);
  assert.equal(comfortable.highFocus.lowNote, 'mid2G');
  assert.equal(comfortable.highFocus.highNote, 'hiC');

  const song = { id: 't1', range: { low: 'mid1G', high: 'hiE' } };
  const resHiC = suggestKeyVariantsForSong(song, null, { targetHighNote: 'hiC' });
  assert.equal(resHiC.lowKeep.lowNote, 'mid1C');
  assert.equal(resHiC.highFocus.key, -4);
  assert.equal(resHiC.highFocus.highNote, 'hiC');
  assert.equal(resHiC.highFocus.statusLabel, '両方クリア');

  const wideSong = { id: 't2', range: { low: 'mid1C', high: 'hiF' } };
  const wideHiC = suggestKeyVariantsForSong(wideSong, null, { targetHighNote: 'hiC' });
  assert.equal(wideHiC.lowKeep.key, 0);
  assert.equal(wideHiC.lowKeep.severity, 'highLoad');
  assert.equal(wideHiC.highFocus.key, -5);
  assert.equal(wideHiC.highFocus.lowDeficit, 5);

  const wideHiD = suggestKeyVariantsForSong(wideSong, null, { targetHighNote: 'hiD' });
  assert.equal(wideHiD.highFocus.key, -3);
  assert.equal(wideHiD.highFocus.lowDeficit, 3);

  const ultraWide = { id: 't3', range: { low: 'mid1C', high: 'hihiD' } };
  const ultraRes = suggestKeyVariantsForSong(ultraWide, null, { targetHighNote: 'hiC' });
  assert.equal(ultraRes.lowKeep.severity, 'wideRange');
});

test('cloud merge applies a newer remote range update to the local song', () => {
  const merged = mergeSongStates({
    songs: [
      { id: 's-172', title: 'メルト', artist: 'ryo', range: null, keys: [{ value: 0, status: 'verified' }], updatedAt: 100 },
      { id: 'local-only', title: 'ローカルのみ', range: null, updatedAt: 150 }
    ],
    tombstones: {},
    cloudSongs: [
      {
        id: 's-172', title: 'メルト', artist: 'ryo',
        range: { low: 'mid1G', high: 'hiC' },
        keys: [{ value: 0, status: 'verified' }],
        updatedAt: 200
      },
      { id: 'remote-new', title: 'リモート新曲', range: { low: 'mid1C', high: 'hiA' }, updatedAt: 210 }
    ],
    cloudTombstones: {}
  });
  const updated = merged.songs.find(song => song.id === 's-172');
  assert.deepEqual(updated.range, { low: 'mid1G', high: 'hiC' });
  assert.equal(updated.updatedAt, 200);
  assert.ok(merged.songs.some(song => song.id === 'local-only'));
  assert.ok(merged.songs.some(song => song.id === 'remote-new'));
});

test('analysis request records follow the shared queue contract and deduplicate active songs', () => {
  const record = buildAnalysisRequestRecord({
    title: ' メルト ',
    artist: ' ryo ',
    vocalType: 'unknown',
    youtubeUrl: ' https://youtu.be/example '
  }, { now: 12345, id: 'req-fixed' });
  assert.equal(record.id, 'req-fixed');
  assert.equal(record.songId, null);
  assert.equal(record.title, 'メルト');
  assert.equal(record.artist, 'ryo');
  assert.equal(record.vocalType, 'auto');
  assert.equal(record.youtubeUrl, 'https://youtu.be/example');
  assert.equal(record.source, 'app');
  assert.equal(record.status, 'pending');
  assert.equal(record.resultRange, null);
  assert.equal(record.error, null);
  assert.equal(record.createdAt, 12345);
  assert.equal(record.updatedAt, 12345);
  assert.throws(() => buildAnalysisRequestRecord({ title: '   ' }), /title/);

  const pending = { id: 'req-1', songId: 's-172', title: 'メルト', artist: 'ryo', status: 'pending' };
  const completed = { id: 'req-0', songId: 's-172', title: 'メルト', artist: 'ryo', status: 'completed' };
  assert.equal(
    findMatchingAnalysisRequest([completed, pending], { songId: 's-172', title: '別名' })?.id,
    'req-1'
  );
  assert.equal(
    findMatchingAnalysisRequest([completed, pending], { title: 'メ ルト', artist: 'ryo' })?.id,
    'req-1'
  );
});

test('requestAnalysis does not create a duplicate active pending request', async () => {
  const documents = new Map();
  const collection = {
    where: (field, op, value) => ({
      get: async () => ({
        docs: [...documents.entries()]
          .filter(([, data]) => data[field] === value)
          .map(([id, data]) => ({ id, data: () => data }))
      })
    }),
    doc: id => ({
      set: async value => { documents.set(id, value); }
    })
  };
  const cloud = new CloudSync({});
  cloud.enabled = true;
  cloud.user = { uid: 'user' };
  cloud.db = { collection: () => collection };

  const first = await cloud.requestAnalysis({ title: 'メルト', artist: 'ryo' });
  const second = await cloud.requestAnalysis({ title: 'メルト', artist: 'ryo' });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.request.id, first.request.id);
  assert.equal(documents.size, 1);
});


test('comfortable lower bound excludes octave-down entries and low outliers', () => {
  const normalSongs = [
    { id: 'n1', isBaseline: true, range: { low: 'mid1G', high: 'hiC' }, keys: [{ value: 0, status: 'verified' }] },
    { id: 'n2', isBaseline: true, range: { low: 'mid1A', high: 'hiA' }, keys: [{ value: 0, status: 'verified' }] },
    { id: 'n3', isBaseline: true, range: { low: 'mid1C', high: 'hiG' }, keys: [{ value: 0, status: 'verified' }] },
    { id: 'n4', isBaseline: true, range: { low: 'mid2C', high: 'hiD' }, keys: [{ value: 0, status: 'verified' }] },
    { id: 'n5', isBaseline: true, range: { low: 'mid2G', high: 'hihiC' }, keys: [{ value: 0, status: 'verified' }] }
  ];
  const base = analyzeUserVocalRange(normalSongs);
  const withOctaveDown = analyzeUserVocalRange([
    ...normalSongs,
    {
      id: 'oct', isBaseline: true, range: { low: 'low2A', high: 'mid1A' },
      keys: [{ value: 0, status: 'verified', octaveDown: true }]
    },
    {
      id: 'oct-prop', isBaseline: true, range: { low: 'low1G', high: 'mid1G' },
      keys: [{ value: 0, status: 'verified', octave: -1 }]
    }
  ]);
  assert.ok(base.practicalLow?.midi != null);
  assert.ok(base.practicalLow.midi >= noteToMidi('mid1A'));
  assert.equal(withOctaveDown.practicalLow.midi, base.practicalLow.midi);
  assert.ok(withOctaveDown.entries.some(entry => entry.octaveDown));
});

test('lower-bound outliers are ignored when enough normal samples exist', () => {
  const songs = [
    { id: 'o', isBaseline: true, range: { low: 'low2A', high: 'hiC' }, keys: [{ value: 0, status: 'verified' }] },
    ...[66, 67, 68, 69, 70, 71].map((lowMidi, index) => ({
      id: `s${index}`, isBaseline: true,
      range: { low: midiToNote(lowMidi), high: 'hiC' },
      keys: [{ value: 0, status: 'verified' }]
    }))
  ];
  const result = analyzeUserVocalRange(songs);
  assert.ok(result.practicalLow.midi > noteToMidi('mid1C'));
});

test('range registration partition separates registered and unregistered songs', () => {
  const songs = [
    { id: 'a', range: { low: 'mid1G', high: 'hiC' } },
    { id: 'b', range: null },
    { id: 'c', range: { low: '', high: '' } },
    { id: 'd', range: { low: null, high: 'hiA' } }
  ];
  const { registered, unregistered } = partitionSongsByRangeRegistration(songs);
  assert.deepEqual(registered.map(song => song.id), ['a', 'd']);
  assert.deepEqual(unregistered.map(song => song.id), ['b', 'c']);
  assert.equal(hasRegisteredRange(songs[0]), true);
  assert.equal(hasRegisteredRange(songs[1]), false);
});

test('baseline-aware partition puts baseline-off songs in the unregistered list', () => {
  const songs = [
    { id: 'registered', range: { low: 'mid1G', high: 'hiC' }, isBaseline: true },
    { id: 'no-range', range: null, isBaseline: false },
    { id: 'empty-range', range: { low: '', high: '' }, isBaseline: true },
    { id: 'baseline-off', range: { low: 'mid1G', high: 'hiD' }, isBaseline: false },
    { id: 'baseline-unset', range: { low: 'mid2C', high: 'hiA' } }
  ];
  const { registered, unregistered, rangeMissing, baselineOff } = partitionSongsByBaselineRegistration(songs);
  assert.deepEqual(registered.map(song => song.id), ['registered']);
  assert.deepEqual(unregistered.map(song => song.id), ['no-range', 'empty-range', 'baseline-off', 'baseline-unset']);
  assert.deepEqual(rangeMissing.map(song => song.id), ['no-range', 'empty-range']);
  assert.deepEqual(baselineOff.map(song => song.id), ['baseline-off', 'baseline-unset']);
  assert.equal(unregistered.length + registered.length, songs.length);
});

test('unregistered list shows range for baseline-off songs plus the baseline-off badge', () => {
  const songs = [
    { id: 'a', title: '音域なし曲', range: null, isBaseline: false },
    { id: 'b', title: '基準外曲', range: { low: 'mid1G', high: 'hiD' }, isBaseline: false },
    { id: 'c', title: '登録曲', range: { low: 'mid1G', high: 'hiC' }, isBaseline: true }
  ];
  const { registered, unregistered, rangeMissing, baselineOff } = partitionSongsByBaselineRegistration(songs);
  assert.deepEqual(registered.map(song => song.id), ['c']);
  const html = renderUnregisteredSongs(unregistered, songs.length, {
    rangeMissingCount: rangeMissing.length,
    baselineOffCount: baselineOff.length
  });
  assert.match(html, /未登録 2曲 \/ 全3曲/);
  assert.match(html, /音域なし 1曲・基準外 1曲/);
  assert.match(html, /音域なし曲[\s\S]*?音域未登録/);
  assert.match(html, /基準外曲[\s\S]*?mid1G 〜 hiD[\s\S]*?基準外/);
  assert.equal((html.match(/data-action="open-analysis-song-detail"/g) || []).length, 2);
  assert.doesNotMatch(html, /登録曲/);
});

test('song detail modal renders baseline selection from its draft state', () => {
  const previousDocument = globalThis.document;
  const container = { innerHTML: '' };
  globalThis.document = { getElementById: id => id === 'song-detail-modal-content' ? container : null };
  try {
    const app = {
      songs: [{ id: 'song', title: 'テスト曲', keys: [], range: { low: 'mid1C', high: 'hiC' } }],
      analysisSongDetailId: 'song',
      analysisRangeDraft: { low: 'mid1C', high: 'hiC' },
      analysisKeyDraft: [],
      analysisBaselineDraft: true
    };
    renderSongDetailModal(app);
    assert.match(container.innerHTML, /data-change-action="set-analysis-baseline" checked/);
    assert.match(container.innerHTML, /マイ音域の基準に含める/);

    app.analysisBaselineDraft = false;
    renderSongDetailModal(app);
    assert.match(container.innerHTML, /data-change-action="set-analysis-baseline"\s+class=/);
    assert.doesNotMatch(container.innerHTML, /data-change-action="set-analysis-baseline" checked/);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});


test('high registered range keeps both original and shifted notes visible', () => {
  const song = {
    id: 's-251',
    title: 'のだ',
    range: { low: 'mid1D#', high: 'hihiG' },
    keys: [{ value: 3, status: 'verified' }]
  };
  const shifted = calcShiftedRange(song.range, 3, false);
  assert.equal(shifted.low, 'mid1F#');
  assert.equal(shifted.high, 'hihiG#');
  assert.equal(noteToMidi(song.range.high), 91);
  assert.equal(midiToNote(91), 'hihiG');
});

test('analysis request panel shows submitting, pending, and error states', () => {
  const song = { id: 's-1', title: 'A leaf letter', artist: 'KEI' };
  const submittingHtml = renderAnalysisRequestPanel({
    analysisRequestSubmittingIds: new Set(['s-1']),
    analysisRequestInFlight: new Map([['s-1', Promise.resolve()]]),
    getAnalysisRequestError: () => ''
  }, song);
  assert.match(submittingHtml, /disabled/);
  assert.match(submittingHtml, /送信中/);

  const pendingHtml = renderAnalysisRequestPanel({
    getActiveAnalysisRequestForSong: () => ({ id: 'req-1', status: 'pending' }),
    analysisRequestCancellingIds: new Set()
  }, song);
  assert.match(pendingHtml, /解析待ち（PC起動時に自動解析）/);
  assert.match(pendingHtml, /data-action="cancel-analysis-request"/);

  const errorHtml = renderAnalysisRequestPanel({
    analysisRequestSubmittingIds: new Set(),
    getAnalysisRequestError: () => 'network error'
  }, song);
  assert.match(errorHtml, /network error/);
});

test('analysis queue lists active requests and offers per-request cancellation', () => {
  const app = {
    analysisRequests: [
      { id: 'req-1', songId: 's-1', title: 'メルト', artist: 'ryo', status: 'pending' },
      { id: 'req-2', songId: 's-2', title: '別曲', artist: '作者', status: 'processing' }
    ],
    analysisRequestCancellingIds: new Set()
  };
  const html = renderAnalysisQueue(app);
  assert.match(html, /<details[^>]*data-analysis-queue/);
  assert.doesNotMatch(html, /data-analysis-queue[^>]* open/);
  assert.match(html, /解析待ちキュー 2件<span[^>]*>（解析中: 別曲）/);
  assert.match(html, /メルト/);
  assert.match(html, /data-request-id="req-1"/);
  assert.match(html, /data-action="cancel-analysis-request"/);
  assert.match(html, /解析中/);

  const expandedHtml = renderAnalysisQueue({ ...app, analysisQueueExpanded: true });
  assert.match(expandedHtml, /data-analysis-queue[^>]* open/);
  assert.equal(renderAnalysisQueue({ analysisRequests: [] }), '');
});

test('analysis request merge keeps active records and respects dismissed ids', () => {
  const merged = mergeActiveAnalysisRequests(
    [{ id: 'req-local', title: 'ローカル', status: 'pending', createdAt: 2 }],
    [
      { id: 'req-remote', title: 'リモート', status: 'pending', createdAt: 1 },
      { id: 'req-local', title: 'ローカル', status: 'pending', createdAt: 2 },
      { id: 'req-canceled', title: '取消', status: 'pending', createdAt: 3 },
      { id: 'req-done', title: '完了', status: 'completed', createdAt: 4 }
    ],
    new Set(['req-canceled'])
  );
  assert.deepEqual(merged.map(item => item.id), ['req-remote', 'req-local']);
});

test('concurrent requestAnalysis calls share one in-flight request', async () => {
  const documents = new Map();
  let writes = 0;
  const collection = {
    where: (field, op, value) => ({
      get: async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return {
          docs: [...documents.entries()]
            .filter(([, data]) => data[field] === value)
            .map(([id, data]) => ({ id, data: () => data }))
        };
      }
    }),
    doc: id => ({
      set: async value => { writes += 1; documents.set(id, value); }
    })
  };
  const cloud = new CloudSync({});
  cloud.enabled = true;
  cloud.user = { uid: 'user' };
  cloud.db = { collection: () => collection };

  const [first, second] = await Promise.all([
    cloud.requestAnalysis({ songId: 's-1', title: 'A leaf letter', artist: 'KEI' }),
    cloud.requestAnalysis({ songId: 's-1', title: 'A leaf letter', artist: 'KEI' })
  ]);
  assert.equal(writes, 1);
  assert.equal(documents.size, 1);
  assert.equal(first.request.id, second.request.id);
});

test('cancelAnalysisRequest deletes the queue document', async () => {
  const deleted = [];
  const cloud = new CloudSync({});
  cloud.enabled = true;
  cloud.user = { uid: 'user' };
  cloud.db = {
    collection: () => ({
      doc: id => ({
        delete: async () => { deleted.push(id); }
      })
    })
  };
  await cloud.cancelAnalysisRequest('req-1');
  assert.deepEqual(deleted, ['req-1']);
  await assert.rejects(() => cloud.cancelAnalysisRequest(''), /request id/);
});


test('my range fit classifies inside, near, and outside ranges', () => {
  assert.equal(classifyMyRangeFit('mid1C', 'hiC', DEFAULT_MY_RANGE), 'fit');
  assert.equal(classifyMyRangeFit('mid1C', 'hiC#', DEFAULT_MY_RANGE), 'near');
  assert.equal(classifyMyRangeFit('mid1A#', 'hiC', DEFAULT_MY_RANGE), 'near');
  assert.equal(classifyMyRangeFit('mid1A', 'hiC', DEFAULT_MY_RANGE), 'outside');
  assert.equal(classifyMyRangeFit('mid1C', 'hiD', DEFAULT_MY_RANGE), 'near');
  assert.equal(classifyMyRangeFit('mid1C', 'hiD#', DEFAULT_MY_RANGE), 'outside');
  assert.equal(classifyMyRangeFit(null, 'hiC', DEFAULT_MY_RANGE), null);
});

test('my range normalization keeps valid settings and falls back on invalid input', () => {
  assert.deepEqual(normalizeMyRange({ low: 'mid1G', high: 'hiA' }), { low: 'mid1G', high: 'hiA' });
  assert.deepEqual(normalizeMyRange({ low: 'hiC', high: 'mid1C' }), { ...DEFAULT_MY_RANGE });
  assert.deepEqual(normalizeMyRange({ low: 'bad', high: 'hiC' }), { ...DEFAULT_MY_RANGE });
  assert.deepEqual(normalizeMyRange(null), { ...DEFAULT_MY_RANGE });
});

test('estimated range mark is suppressed for baseline songs', () => {
  const estimated = { range: { low: 'mid1C', high: 'hiA', estimated: true }, isBaseline: false };
  assert.equal(isEstimatedRange(estimated), true);
  assert.equal(isEstimatedRange({ ...estimated, isBaseline: undefined }), true);
  assert.equal(isEstimatedRange({ ...estimated, isBaseline: true }), false);
  assert.equal(isEstimatedRange({ range: { low: 'mid1C', high: 'hiA' }, isBaseline: false }), false);
  assert.equal(isEstimatedRange({ range: null, isBaseline: false }), false);
});

test('unregistered list shows estimated badge only for non-baseline estimated songs', () => {
  const songs = [
    { id: 'est', title: '推定曲', range: { low: 'mid1G', high: 'hiD', estimated: true }, isBaseline: false },
    { id: 'fixed', title: '確定曲', range: { low: 'mid1G', high: 'hiD' }, isBaseline: false }
  ];
  const html = renderUnregisteredSongs(songs, songs.length, { rangeMissingCount: 0, baselineOffCount: 2 });
  assert.equal((html.match(/class="estimated-badge"/g) || []).length, 1);
  assert.match(html, /推定曲[\s\S]*?mid1G 〜 hiD<span class="estimated-badge"/);
});
