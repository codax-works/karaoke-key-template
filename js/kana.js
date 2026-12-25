import { KANJI_INDEX_MAP } from '../data/initialSongs.js';

export function normalizeSearchText(text) {
  return String(text || '').normalize('NFKC')
    .replace(/[\u3041-\u3096]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60))
    .replace(/[\s\u3000]/g, '').toLowerCase();
}

// 小書き文字を通常文字と同じ読みとして扱う。
const SMALL_KANA_MAP = {
  'ァ': 'ア', 'ィ': 'イ', 'ゥ': 'ウ', 'ェ': 'エ', 'ォ': 'オ',
  'ッ': 'ツ', 'ャ': 'ヤ', 'ュ': 'ユ', 'ョ': 'ヨ', 'ヮ': 'ワ',
  'ヵ': 'カ', 'ヶ': 'ケ'
};

const DAKUTEN_MAP = {
  'ガ': 'カ', 'ギ': 'キ', 'グ': 'ク', 'ゲ': 'ケ', 'ゴ': 'コ',
  'ザ': 'サ', 'ジ': 'シ', 'ズ': 'ス', 'ゼ': 'セ', 'ゾ': 'ソ',
  'ダ': 'タ', 'ヂ': 'チ', 'ヅ': 'ツ', 'デ': 'テ', 'ド': 'ト',
  'バ': 'ハ', 'ビ': 'ヒ', 'ブ': 'フ', 'ベ': 'ヘ', 'ボ': 'ホ',
  'パ': 'ハ', 'ピ': 'ヒ', 'プ': 'フ', 'ペ': 'ヘ', 'ポ': 'ホ',
  'ヴ': 'ウ'
};

// 現代仮名遣いで使われないヰ・ヱは、発音に合わせてイ・エとして扱う。
const SPECIAL_KANA_MAP = {
  'ヰ': 'イ',
  'ヱ': 'エ'
};

const BASE_KANA_MAP = { ...SMALL_KANA_MAP, ...DAKUTEN_MAP, ...SPECIAL_KANA_MAP };

// 五十音の基本順序。濁音・半濁音は清音の直後に置く。
const KANA_ROWS = [
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['カ', 'キ', 'ク', 'ケ', 'コ'],
  ['サ', 'シ', 'ス', 'セ', 'ソ'],
  ['タ', 'チ', 'ツ', 'テ', 'ト'],
  ['ナ', 'ニ', 'ヌ', 'ネ', 'ノ'],
  ['ハ', 'ヒ', 'フ', 'ヘ', 'ホ'],
  ['マ', 'ミ', 'ム', 'メ', 'モ'],
  ['ヤ', 'ユ', 'ヨ'],
  ['ラ', 'リ', 'ル', 'レ', 'ロ'],
  ['ワ', 'ヲ', 'ン']
];

const VOWEL_ROWS = [
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'ウ', 'オ'],
  ['ア', 'イ', 'ウ', 'エ', 'オ'],
  ['ア', 'オ', null]
];

const KANA_INDEX = new Map();
const VOWEL_MAP = new Map();

KANA_ROWS.forEach((row, rowIndex) => {
  row.forEach((kana, columnIndex) => {
    KANA_INDEX.set(kana, KANA_INDEX.size);
    const vowel = VOWEL_ROWS[rowIndex][columnIndex];
    if (vowel) VOWEL_MAP.set(kana, vowel);
  });
});

function getBaseKana(ch) {
  return BASE_KANA_MAP[ch] || ch;
}

function getVowel(ch) {
  return VOWEL_MAP.get(getBaseKana(ch)) || null;
}

// 五十音ソート用の読みを正規化
// ・titleReading / artistReading を最優先
// ・読み未設定の漢字は KANJI_INDEX_MAP をフォールバック利用
// ・ひらがな→カタカナ
// ・長音は直前文字の母音へ展開
// ・記号や空白は比較から除外
export function normalizeReading(text, reading) {
  const hasReading = !!(reading && reading.trim());
  let str = (hasReading ? reading : (text || '')).normalize('NFKC');

  if (!hasReading) {
    str = Array.from(str).map(ch => KANJI_INDEX_MAP[ch] || ch).join('');
  }

  str = str.replace(/[\u3041-\u3096]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) + 0x60)
  );

  let expanded = '';
  let lastVowel = null;
  for (const ch of str) {
    if (ch === 'ー') {
      if (lastVowel) expanded += lastVowel;
      continue;
    }
    expanded += ch;
    lastVowel = getVowel(ch);
  }

  return expanded
    .replace(/[\s\u3000・･、。，．.!！?？「」『』（）()［］\[\]【】☆★♪〜～]/g, '')
    .toUpperCase();
}

// 五十音の1文字ごとの順序を明示する。
// localeCompare('ja') に任せず、ア行→カ行→…の順を固定する。
export function getKanaOrderKey(text, reading) {
  const normalized = normalizeReading(text, reading);

  let key = '';
  for (const ch of normalized) {
    const base = getBaseKana(ch);
    const index = KANA_INDEX.get(base);

    if (index === undefined) {
      // 英数字などは五十音の後ろへ。
      // 同じ文字同士の比較が安定するよう Unicode 値を残す。
      key += `9${String(ch.codePointAt(0)).padStart(6, '0')}`;
      continue;
    }

    // 清音=0、濁音=1、半濁音=2、小書き=3
    let variant = 0;
    if (DAKUTEN_MAP[ch]) variant = /[パピプペポ]/.test(ch) ? 2 : 1;
    if (SMALL_KANA_MAP[ch]) variant = 3;

    key += `${String(index).padStart(2, '0')}${variant}`;
  }

  return key;
}

// 五十音の「行」判定
// 読みが未設定の漢字は KANJI_INDEX_MAP をフォールバック利用する。
export function getInitialGyou(text, reading) {
  const normalized = normalizeReading(text, reading);
  if (!normalized) return '他';

  const first = getBaseKana(normalized.charAt(0));

  if ('アイウエオ'.includes(first)) return 'あ';
  if ('カキクケコ'.includes(first)) return 'か';
  if ('サシスセソ'.includes(first)) return 'さ';
  if ('タチツテト'.includes(first)) return 'た';
  if ('ナニヌネノ'.includes(first)) return 'な';
  if ('ハヒフヘホ'.includes(first)) return 'は';
  if ('マミムメモ'.includes(first)) return 'ま';
  if ('ヤユヨ'.includes(first)) return 'や';
  if ('ラリルレロ'.includes(first)) return 'ら';
  if ('ワヲン'.includes(first)) return 'わ';

  return '他';
}

// 楽曲のソートキーと五十音（行）をまとめて事前計算する。
export function getSongSortMeta(song) {
  return {
    titleKey: getKanaOrderKey(song.title, song.titleReading),
    artistKey: getKanaOrderKey(song.artist, song.artistReading),
    titleGyou: getInitialGyou(song.title, song.titleReading),
    artistGyou: getInitialGyou(song.artist, song.artistReading)
  };
}
