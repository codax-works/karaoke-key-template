const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const LETTER_OFFSETS = {
  A: 0, 'A#': 1, B: 2, C: 3, 'C#': 4, D: 5, 'D#': 6,
  E: 7, F: 8, 'F#': 9, G: 10, 'G#': 11
};

const ZONES = [
  { name: 'low2', minMidi: 21, maxMidi: 32 },
  { name: 'low1', minMidi: 33, maxMidi: 44 },
  { name: 'mid1', minMidi: 45, maxMidi: 56 },
  { name: 'mid2', minMidi: 57, maxMidi: 68 },
  { name: 'hi', minMidi: 69, maxMidi: 80 },
  { name: 'hihi', minMidi: 81, maxMidi: 92 }
];

const ZONE_BY_NAME = new Map(ZONES.map(zone => [zone.name, zone]));
const MIN_MIDI = ZONES[0].minMidi;
const MAX_MIDI = ZONES[ZONES.length - 1].maxMidi;

export function noteToMidi(noteStr) {
  if (typeof noteStr !== 'string') return null;

  const normalized = noteStr
    .trim()
    .normalize('NFKC')
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b');

  const match = normalized.match(/^(low2|low1|mid1|mid2|hihi|hi)([A-G])([#b]?)$/i);
  if (!match) return null;

  const zone = ZONE_BY_NAME.get(match[1].toLowerCase());
  if (!zone) return null;

  const letter = match[2].toUpperCase();
  const accidental = match[3];
  const base = zone.minMidi + LETTER_OFFSETS[letter];
  const midi = base + (accidental === '#' ? 1 : accidental === 'b' ? -1 : 0);

  if (midi < MIN_MIDI || midi > MAX_MIDI) return null;
  return midi;
}

export function midiToNote(midi) {
  if (!Number.isFinite(midi)) return null;

  const value = Math.round(midi);
  if (value < MIN_MIDI || value > MAX_MIDI) return null;

  const zone = ZONES.find(item => value >= item.minMidi && value <= item.maxMidi);
  if (!zone) return null;

  const noteName = NOTE_NAMES[((value % 12) + 12) % 12];
  return `${zone.name}${noteName}`;
}

export function calcShiftedRange(range, keyValue, octaveDown = false) {
  if (!range || typeof range !== 'object') return null;

  const numericKey = Number(keyValue);
  const keyShift = Number.isFinite(numericKey) ? Math.trunc(numericKey) : 0;
  const shift = keyShift - (octaveDown ? 12 : 0);

  const shiftNote = note => {
    const midi = noteToMidi(note);
    if (midi === null) return null;
    const shifted = Math.max(MIN_MIDI, Math.min(MAX_MIDI, midi + shift));
    return midiToNote(shifted);
  };

  return {
    low: shiftNote(range.low),
    high: shiftNote(range.high),
    falsetto: shiftNote(range.falsetto)
  };
}

export function hasRegisteredRange(song) {
  const range = song && song.range;
  return !!(range && typeof range === 'object' && (range.low || range.high || range.falsetto));
}

export function partitionSongsByRangeRegistration(songs) {
  const registered = [];
  const unregistered = [];
  (Array.isArray(songs) ? songs : []).forEach(song => {
    if (!song) return;
    if (hasRegisteredRange(song) && song.isBaseline !== false) registered.push(song);
    else unregistered.push(song);
  });
  return { registered, unregistered };
}

export function classifySongBaselineRegistration(song) {
  if (!song || !hasRegisteredRange(song)) return 'rangeMissing';
  return song.isBaseline === true ? 'registered' : 'baselineOff';
}

export function partitionSongsByBaselineRegistration(songs) {
  const registered = [];
  const unregistered = [];
  const rangeMissing = [];
  const baselineOff = [];
  (Array.isArray(songs) ? songs : []).forEach(song => {
    if (!song) return;
    const kind = classifySongBaselineRegistration(song);
    if (kind === 'registered') {
      registered.push(song);
      return;
    }
    unregistered.push(song);
    (kind === 'baselineOff' ? baselineOff : rangeMissing).push(song);
  });
  return { registered, unregistered, rangeMissing, baselineOff };
}

function toNoteObject(midi) {
  if (midi === null || midi === undefined || !Number.isFinite(midi)) return null;
  const rounded = Math.round(midi);
  return { midi: rounded, note: midiToNote(rounded) };
}

function findZone(midi) {
  return ZONES.find(zone => midi >= zone.minMidi && midi <= zone.maxMidi) || null;
}

function uniqueEntries(entries) {
  const seen = new Set();
  return entries.filter(entry => {
    const key = `${entry.songId}:${entry.keyIndex}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function removeLowOutliers(sortedEntries, field) {
  if (sortedEntries.length < 4) return sortedEntries;
  const values = sortedEntries.map(entry => entry[field]);
  const quantile = ratio => {
    const position = (values.length - 1) * ratio;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    const weight = position - lower;
    return values[lower] * (1 - weight) + values[upper] * weight;
  };
  const q1 = quantile(0.25);
  const q3 = quantile(0.75);
  const lowerFence = q1 - 1.5 * (q3 - q1);
  const filtered = sortedEntries.filter(entry => entry[field] >= lowerFence);
  return filtered.length ? filtered : sortedEntries;
}

function percentileEntry(sortedEntries, ratio, field) {
  if (!sortedEntries.length) {
    return { midi: null, note: null, rawValue: null, contributors: [] };
  }

  const position = (sortedEntries.length - 1) * ratio;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sortedEntries[lower][field];
  const upperValue = sortedEntries[upper][field];
  const weight = position - lower;
  const rawValue = lower === upper
    ? lowerValue
    : lowerValue * (1 - weight) + upperValue * weight;
  const midi = Math.round(rawValue);
  const indexSet = new Set([lower, upper]);

  return {
    midi,
    note: midiToNote(midi),
    rawValue,
    contributors: uniqueEntries(sortedEntries.filter((_, index) => indexSet.has(index)))
  };
}

function buildHistogram(entries, field, axisMinMidi = null, axisMaxMidi = null) {
  const values = entries.map(entry => entry[field]).filter(value => Number.isFinite(value)).map(value => Math.max(MIN_MIDI, Math.min(MAX_MIDI, Math.round(value))));
  const totalSongs = new Set(
    entries.filter(entry => Number.isFinite(entry[field])).map(entry => entry.songId)
  ).size;
  if (!values.length || totalSongs === 0) {
    return { rows: [], totalSongs, minMidi: axisMinMidi, maxMidi: axisMaxMidi };
  }

  const grouped = new Map();
  entries.forEach(entry => {
    const rawValue = entry[field];
    if (!Number.isFinite(rawValue)) return;
    const value = Math.max(MIN_MIDI, Math.min(MAX_MIDI, Math.round(rawValue)));
    if (!grouped.has(value)) grouped.set(value, []);
    grouped.get(value).push(entry);
  });

  const minMidi = Math.max(MIN_MIDI, Math.min(MAX_MIDI, Number.isFinite(axisMinMidi) ? Math.floor(axisMinMidi) : Math.min(...values)));
  const maxMidi = Math.max(MIN_MIDI, Math.min(MAX_MIDI, Number.isFinite(axisMaxMidi) ? Math.ceil(axisMaxMidi) : Math.max(...values)));
  const rows = [];

  for (let midi = minMidi; midi <= maxMidi; midi += 1) {
    const rowEntries = grouped.get(midi) || [];
    const seenSongs = new Set();
    const uniqueBySong = rowEntries.filter(entry => {
      if (seenSongs.has(entry.songId)) return false;
      seenSongs.add(entry.songId);
      return true;
    });
    rows.push({
      midi,
      note: midiToNote(midi),
      count: uniqueBySong.length,
      entries: uniqueBySong
    });
  }

  return { rows, totalSongs, minMidi, maxMidi };
}

export function analyzeUserVocalRange(songs, scoreThreshold = null) {
  const list = Array.isArray(songs) ? songs : [];
  const entries = [];
  const songZoneCounts = new Map();

  list.forEach(song => {
    if (!song || song.isBaseline !== true || !song.range) return;
    if (scoreThreshold !== null && !(Number.isFinite(Number(song.score)) && Number(song.score) >= scoreThreshold)) return;

    let songLow = noteToMidi(song.range.low);
    const rawHigh = noteToMidi(song.range.high);
    const rawFalsetto = noteToMidi(song.range.falsetto);
    const songHigh = rawHigh === null ? rawFalsetto : rawFalsetto === null ? rawHigh : Math.max(rawHigh, rawFalsetto);
    if (songLow === null || songHigh === null) return;
    if (songLow > songHigh) [songLow] = [songHigh];
    const normalizedLow = Math.min(noteToMidi(song.range.low), songHigh);
    const normalizedHigh = Math.max(noteToMidi(song.range.low), songHigh);

    const allKeys = Array.isArray(song.keys) ? song.keys : [];
    const verifiedKeys = allKeys
      .map((key, index) => ({ key, index }))
      .filter(({ key }) =>
        key &&
        key.status === 'verified' &&
        Number.isFinite(Number(key.value))
      );
    if (!verifiedKeys.length) return;

    const songFalsetto = noteToMidi(song.range.falsetto);
    const originalRange = {
      low: song.range.low || null,
      high: song.range.high || null,
      falsetto: song.range.falsetto || null
    };
    let songMaxActualHigh = null;

    verifiedKeys.forEach(({ key, index }) => {
      const keyValue = Math.trunc(Number(key.value));
      const numericOctave = Number(key.octave);
      const hasOctave = key.octave !== undefined && key.octave !== null && key.octave !== '' && Number.isFinite(numericOctave);
      const octaveValue = Boolean(key.octaveDown) ? -1 : (hasOctave ? Math.trunc(numericOctave) : 0);
      const octaveDown = octaveValue < 0;
      const shift = keyValue + octaveValue * 12;
      const low = Math.max(MIN_MIDI, Math.min(MAX_MIDI, normalizedLow + shift));
      const high = Math.max(MIN_MIDI, Math.min(MAX_MIDI, normalizedHigh + shift));
      const falsetto = songFalsetto === null ? null : songFalsetto + shift;

      entries.push({
        songId: song.id,
        title: song.title || '',
        titleReading: song.titleReading || '',
        artist: song.artist || '',
        keyIndex: index,
        keyValue,
        octave: octaveValue,
        octaveDown,
        lowMidi: low,
        highMidi: high,
        falsettoMidi: null,
        low: toNoteObject(low),
        high: toNoteObject(high),
        falsetto: null,
        lowNote: midiToNote(low),
        highNote: midiToNote(high),
        falsettoNote: null,
        originalRange
      });

      if (songMaxActualHigh === null || high > songMaxActualHigh) {
        songMaxActualHigh = high;
      }
    });

    const zone = songMaxActualHigh === null ? null : findZone(songMaxActualHigh);
    if (zone) {
      songZoneCounts.set(zone.name, (songZoneCounts.get(zone.name) || 0) + 1);
    }
  });

  const entriesByHigh = [...entries].sort((a, b) => a.highMidi - b.highMidi);
  const entriesByLow = [...entries].sort((a, b) => a.lowMidi - b.lowMidi);
  // The comfortable lower bound should reflect normal-octave singing only.
  // Octave-down entries (octave < 0) are shifted far below the singer's real
  // range and must not drag the percentile down to notes they never sing.
  const comfortableLowEntries = removeLowOutliers(entries
    .filter(entry => !(Number(entry.octave) < 0 || entry.octaveDown))
    .sort((a, b) => a.lowMidi - b.lowMidi), 'lowMidi');
  const falsettoEntries = entries
    .filter(entry => Number.isFinite(entry.falsettoMidi))
    .sort((a, b) => a.falsettoMidi - b.falsettoMidi);

  const stableLow = percentileEntry(comfortableLowEntries, 0.2, 'lowMidi');
  const stableHigh = percentileEntry(entriesByHigh, 0.75, 'highMidi');
  const medianHigh = percentileEntry(entriesByHigh, 0.5, 'highMidi');
  const highCounts = new Map();
  entriesByHigh.forEach(entry => highCounts.set(entry.highMidi, (highCounts.get(entry.highMidi) || 0) + 1));
  const frequentHighMidi = [...highCounts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
  const medianFalsetto = percentileEntry(falsettoEntries, 0.5, 'falsettoMidi');

  const minLowMidi = entriesByLow.length ? entriesByLow[0].lowMidi : null;
  const maxHighMidi = entriesByHigh.length ? entriesByHigh[entriesByHigh.length - 1].highMidi : null;
  const lowValues = entries.map(entry => entry.lowMidi).filter(value => Number.isFinite(value));
  const highValues = entries.map(entry => entry.highMidi).filter(value => Number.isFinite(value));
  const axisValues = [...lowValues, ...highValues];
  const axisMinMidi = axisValues.length ? Math.min(...axisValues) : null;
  const axisMaxMidi = axisValues.length ? Math.max(...axisValues) : null;
  const maxFalsettoMidi = falsettoEntries.length
    ? falsettoEntries[falsettoEntries.length - 1].falsettoMidi
    : null;
  const reachValues = [maxHighMidi, maxFalsettoMidi].filter(value => Number.isFinite(value));
  const maxReachMidi = reachValues.length ? Math.max(...reachValues) : null;

  return {
    sampleCount: entries.length,
    songCount: new Set(entries.map(entry => entry.songId)).size,
    minLow: toNoteObject(minLowMidi),
    stableLow: toNoteObject(stableLow.midi),
    medianHigh: toNoteObject(medianHigh.midi),
    stableHigh: toNoteObject(stableHigh.midi),
    practicalLow: toNoteObject(stableLow.midi),
    frequentHigh: toNoteObject(frequentHighMidi),
    maxHigh: toNoteObject(maxHighMidi),
    medianFalsetto: toNoteObject(medianFalsetto.midi),
    maxFalsetto: toNoteObject(maxFalsettoMidi),
    maxReach: toNoteObject(maxReachMidi),
    falsettoCount: falsettoEntries.length,
    entries: [...entries].sort((a, b) => b.highMidi - a.highMidi),
    distribution: ZONES.map(zone => ({
      zone: zone.name,
      minMidi: zone.minMidi,
      maxMidi: zone.maxMidi,
      count: songZoneCounts.get(zone.name) || 0
    })),
    histograms: {
      low: buildHistogram(entries, 'lowMidi', axisMinMidi, axisMaxMidi),
      high: buildHistogram(entries, 'highMidi', axisMinMidi, axisMaxMidi)
    },
    axis: { minMidi: axisMinMidi, maxMidi: axisMaxMidi }
  };
}

function formatKey(value) {
  return value > 0 ? `+${value}` : `${value}`;
}

function formatKeyRange(minKey, maxKey) {
  return minKey === maxKey ? formatKey(minKey) : `${formatKey(minKey)}〜${formatKey(maxKey)}`;
}

const MIN_APP_KEY = -7;
const MAX_APP_KEY = 7;

export const DEFAULT_MY_RANGE = Object.freeze({ low: 'mid1C', high: 'hiC' });
const MY_RANGE_NEAR_SEMITONES = 2;

export function normalizeMyRange(value) {
  const low = value && typeof value === 'object' ? value.low : null;
  const high = value && typeof value === 'object' ? value.high : null;
  const lowMidi = noteToMidi(low);
  const highMidi = noteToMidi(high);
  if (lowMidi === null || highMidi === null || lowMidi > highMidi) {
    return { ...DEFAULT_MY_RANGE };
  }
  return { low, high };
}

export function classifyMyRangeFit(actualLow, actualHigh, myRange = DEFAULT_MY_RANGE) {
  const lowMidi = noteToMidi(actualLow);
  const highMidi = noteToMidi(actualHigh);
  if (lowMidi === null || highMidi === null) return null;

  const normalizedLow = Math.min(lowMidi, highMidi);
  const normalizedHigh = Math.max(lowMidi, highMidi);
  const range = normalizeMyRange(myRange);
  const myLow = noteToMidi(range.low);
  const myHigh = noteToMidi(range.high);
  if (myLow === null || myHigh === null) return null;

  const lowOverflow = Math.max(0, myLow - normalizedLow);
  const highOverflow = Math.max(0, normalizedHigh - myHigh);
  const overflow = Math.max(lowOverflow, highOverflow);
  if (overflow === 0) return 'fit';
  if (overflow <= MY_RANGE_NEAR_SEMITONES) return 'near';
  return 'outside';
}

export function isEstimatedRange(song) {
  return !!(song && song.isBaseline !== true && song.range && song.range.estimated === true);
}

export const USER_VOCAL_PROFILE = {
  floorNote: 'mid1C',
  absoluteCeilingNote: 'hihiC',
  defaultTargetHighNote: 'hiC',
  targetHighChoices: ['hiA', 'hiA#', 'hiB', 'hiC', 'hiC#', 'hiD']
};

function maxNoteString(first, second) {
  const a = noteToMidi(first);
  const b = noteToMidi(second);
  if (a === null) return b === null ? null : second;
  if (b === null) return first;
  return a >= b ? first : second;
}

function buildAllKeyCandidates(range, songLow, songHigh) {
  const candidates = [];
  for (const octaveDown of [false, true]) {
    for (let key = MIN_APP_KEY; key <= MAX_APP_KEY; key += 1) {
      const shift = key - (octaveDown ? 12 : 0);
      const actualHighMidi = songHigh + shift;
      const actualLowMidi = songLow === null ? null : songLow + shift;
      if (actualHighMidi > MAX_MIDI) continue;
      if (actualLowMidi !== null && actualLowMidi < MIN_MIDI) continue;

      const shifted = calcShiftedRange(range, key, octaveDown) || { low: null, high: null, falsetto: null };
      const lowNote = shifted.low || (actualLowMidi !== null ? midiToNote(actualLowMidi) : null);
      const highNote = maxNoteString(shifted.high, shifted.falsetto) || midiToNote(actualHighMidi);

      candidates.push({
        key,
        octaveDown,
        shift,
        actualLowMidi,
        actualHighMidi,
        lowNote,
        highNote
      });
    }
  }
  return candidates;
}

function comparePreferNatural(a, b) {
  const octDiff = (a.octaveDown ? 1 : 0) - (b.octaveDown ? 1 : 0);
  if (octDiff !== 0) return octDiff;
  const absDiff = Math.abs(a.key) - Math.abs(b.key);
  if (absDiff !== 0) return absDiff;
  return a.key - b.key;
}

export function suggestKeyVariantsForSong(song, userProfile = null, options = {}) {
  if (!song || !song.range) {
    return { variants: [], lowKeep: null, highFocus: null, reason: '原曲音域が未登録です。' };
  }

  const rawHigh = noteToMidi(song.range.high);
  const rawFalsetto = noteToMidi(song.range.falsetto);
  const songHigh = rawHigh === null ? rawFalsetto : rawFalsetto === null ? rawHigh : Math.max(rawHigh, rawFalsetto);
  if (songHigh === null) {
    return { variants: [], lowKeep: null, highFocus: null, reason: '原曲の最高音が未登録です。' };
  }

  const rawLow = noteToMidi(song.range.low);
  const songLow = rawLow !== null && rawLow > songHigh ? songHigh : rawLow;

  const floorNote = options.floorNote || USER_VOCAL_PROFILE.floorNote;
  const absoluteCeilingNote = options.absoluteCeilingNote || USER_VOCAL_PROFILE.absoluteCeilingNote;
  const requestedTarget = options.targetHighNote || USER_VOCAL_PROFILE.defaultTargetHighNote;
  const targetHighNote = USER_VOCAL_PROFILE.targetHighChoices.includes(requestedTarget)
    ? requestedTarget
    : USER_VOCAL_PROFILE.defaultTargetHighNote;

  const floorMidi = noteToMidi(floorNote);
  const absoluteCeilingMidi = noteToMidi(absoluteCeilingNote);
  const targetHighMidi = noteToMidi(targetHighNote);

  const candidates = buildAllKeyCandidates(song.range, songLow, songHigh);
  if (!candidates.length) {
    return { variants: [], lowKeep: null, highFocus: null, reason: '有効なキー候補を算出できませんでした。' };
  }

  // 1. 最低音キープ (mid1C 以上を死守する固定1案)
  let chosenLowKeep = null;
  if (songLow !== null) {
    const validLow = candidates.filter(c => c.actualLowMidi >= floorMidi);
    if (validLow.length > 0) {
      const withinTarget = validLow.filter(c => c.actualHighMidi <= targetHighMidi);
      if (withinTarget.length) {
        withinTarget.sort(songHigh <= targetHighMidi
          ? comparePreferNatural
          : (a, b) => (a.actualLowMidi - b.actualLowMidi) || comparePreferNatural(a, b));
        chosenLowKeep = withinTarget[0];
      } else {
        validLow.sort((a, b) => (a.actualHighMidi - b.actualHighMidi) || comparePreferNatural(a, b));
        chosenLowKeep = validLow[0];
      }
    } else {
      const sortedByLow = [...candidates].sort((a, b) => (b.actualLowMidi - a.actualLowMidi) || comparePreferNatural(a, b));
      chosenLowKeep = sortedByLow[0];
    }
  } else {
    chosenLowKeep = candidates.find(c => c.key === 0 && !c.octaveDown) || candidates[0];
  }

  const lowKeepDeficit = chosenLowKeep.actualLowMidi !== null ? Math.max(0, floorMidi - chosenLowKeep.actualLowMidi) : 0;
  const lowKeepExcessTarget = Math.max(0, chosenLowKeep.actualHighMidi - targetHighMidi);
  const lowKeepExcessAbsolute = Math.max(0, chosenLowKeep.actualHighMidi - absoluteCeilingMidi);

  let lowKeepSeverity = 'comfort';
  let lowKeepStatusLabel = '快適レンジ内';
  if (lowKeepDeficit > 0 || lowKeepExcessAbsolute > 0) {
    lowKeepSeverity = 'wideRange';
    lowKeepStatusLabel = '広音域（サビだけオク下推奨）';
  } else if (lowKeepExcessTarget > 0) {
    lowKeepSeverity = 'highLoad';
    lowKeepStatusLabel = '高音負荷あり（サビオク下も選択肢）';
  }

  const lowKeep = {
    id: 'lowKeep',
    label: `最低音キープ (${floorNote}以上)`,
    key: chosenLowKeep.key,
    octaveDown: chosenLowKeep.octaveDown,
    shift: chosenLowKeep.shift,
    lowNote: chosenLowKeep.lowNote,
    highNote: chosenLowKeep.highNote,
    lowDeficit: lowKeepDeficit,
    highExcess: lowKeepExcessTarget,
    exceedsAbsolute: lowKeepExcessAbsolute > 0,
    severity: lowKeepSeverity,
    statusLabel: lowKeepStatusLabel,
    fits: lowKeepSeverity === 'comfort'
  };

  // 2. 最高音重視 (選択した hiA〜hiD 以下に収める可変案)
  const validHigh = candidates.filter(c => c.actualHighMidi <= targetHighMidi);
  let chosenHighFocus = null;
  if (validHigh.length > 0) {
    validHigh.sort((a, b) => (b.actualHighMidi - a.actualHighMidi)
      || ((songLow !== null ? Number(b.actualLowMidi >= floorMidi) - Number(a.actualLowMidi >= floorMidi) : 0))
      || comparePreferNatural(a, b));
    chosenHighFocus = validHigh[0];
  } else {
    const sortedByHigh = [...candidates].sort((a, b) => (a.actualHighMidi - b.actualHighMidi) || comparePreferNatural(a, b));
    chosenHighFocus = sortedByHigh[0];
  }

  const highFocusLowDeficit = chosenHighFocus.actualLowMidi !== null ? Math.max(0, floorMidi - chosenHighFocus.actualLowMidi) : 0;
  const highFocusExcess = Math.max(0, chosenHighFocus.actualHighMidi - targetHighMidi);

  let highFocusSeverity = 'comfort';
  let highFocusStatusLabel = '両方クリア';
  if (highFocusExcess > 0) {
    highFocusSeverity = 'wideRange';
    highFocusStatusLabel = `上限 +${highFocusExcess}半音超過`;
  } else if (highFocusLowDeficit > 0) {
    highFocusSeverity = 'tradeoff';
    highFocusStatusLabel = `低音 -${highFocusLowDeficit}半音`;
  }

  const highFocus = {
    id: 'highFocus',
    label: `最高音重視 (${targetHighNote}以下)`,
    key: chosenHighFocus.key,
    octaveDown: chosenHighFocus.octaveDown,
    shift: chosenHighFocus.shift,
    lowNote: chosenHighFocus.lowNote,
    highNote: chosenHighFocus.highNote,
    lowDeficit: highFocusLowDeficit,
    highExcess: highFocusExcess,
    severity: highFocusSeverity,
    statusLabel: highFocusStatusLabel,
    fits: highFocusSeverity === 'comfort'
  };

  return {
    variants: [lowKeep, highFocus],
    lowKeep,
    highFocus,
    targetHighNote,
    targetHighChoices: [...USER_VOCAL_PROFILE.targetHighChoices],
    userRange: {
      low: floorMidi,
      high: targetHighMidi,
      comfortHigh: targetHighMidi,
      absoluteHigh: absoluteCeilingMidi
    }
  };
}

export function suggestKeyForSong(song, userProfile = null, options = {}) {
  const res = suggestKeyVariantsForSong(song, userProfile, options);
  if (!res.lowKeep || !res.highFocus) {
    return { minKey: null, maxKey: null, reason: res.reason || '推奨キーを算出できませんでした。' };
  }
  return {
    mode: res.highFocus.octaveDown ? 'octaveDown' : 'normal',
    minKey: res.highFocus.key,
    maxKey: res.lowKeep.key,
    octaveDown: res.highFocus.octaveDown ? { mode: 'octaveDown', minKey: res.highFocus.key, maxKey: res.highFocus.key } : null,
    reason: `${res.lowKeep.label}: ${formatKey(res.lowKeep.key)} / ${res.highFocus.label}: ${formatKey(res.highFocus.key)}`
  };
}
