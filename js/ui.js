import { KARAOKE_STATUS, STATUS_KEYS, GYOU_FILTERS, getStatusDefinition } from './config.js';
import { calcShiftedRange, analyzeUserVocalRange, suggestKeyVariantsForSong, USER_VOCAL_PROFILE, midiToNote, noteToMidi, hasRegisteredRange, partitionSongsByBaselineRegistration, classifyMyRangeFit, DEFAULT_MY_RANGE, isEstimatedRange } from './vocalRange.js';

function renderKeySuggestionCard(song, app) {
  const targetHigh = app?.suggestionTargetHigh || USER_VOCAL_PROFILE.defaultTargetHighNote;
  const suggestion = suggestKeyVariantsForSong(song, null, { targetHighNote: targetHigh });
  if (!suggestion.lowKeep || !suggestion.highFocus) return '';
  const selectedId = app?.suggestionVariantBySong?.[song.id] || 'highFocus';
  const selectedVariant = selectedId === 'lowKeep' ? suggestion.lowKeep : suggestion.highFocus;

  const choicesHtml = suggestion.targetHighChoices.map(note => {
    const active = note === suggestion.targetHighNote;
    const cls = active ? 'is-active' : '';
    return `<button type="button" data-action="set-suggestion-ceiling" data-song-id="${escapeHtml(song.id)}" data-note="${note}" aria-pressed="${active}" class="suggestion-ceiling ${cls}">${note}</button>`;
  }).join('');

  const axisMin = 45;
  const axisMax = 87;
  const position = midi => Math.max(0, Math.min(100, (midi - axisMin) / (axisMax - axisMin) * 100));
  const rangeBar = (lowNote, highNote, tone, label) => {
    const low = noteToMidi(lowNote);
    const high = noteToMidi(highNote);
    if (low === null || high === null) return '';
    const left = position(Math.min(low, high));
    const right = position(Math.max(low, high));
    return `<div class="range-track-row"><span class="range-track-label">${label}</span><div class="range-track"><span class="range-track-fill ${tone}" style="left:${left}%;width:${Math.max(1.5, right - left)}%"></span></div></div>`;
  };

  const renderCard = variant => {
    const octTag = variant.octaveDown ? ' <small>オク下</small>' : '';
    const current = variant.id === selectedId;
    const subtitle = variant.lowDeficit > 0 ? `最低音が${variant.lowDeficit}半音下回る` : variant.severity === 'comfort' ? '快適な音域に収まる' : '高音に負荷あり';
    return `
      <button type="button" class="suggestion-choice ${current ? 'is-current' : ''}" data-action="set-suggestion-variant" data-song-id="${escapeHtml(song.id)}" data-variant="${variant.id}" aria-pressed="${current}">
        <p class="suggestion-choice-label">${current ? '✓ 選択中：' : '候補：'}${variant.id === 'lowKeep' ? '最低音キープ' : '最高音を優先'}</p>
        <strong>${formatKeyVal(variant.key)}${octTag}</strong>
        <p class="suggestion-choice-note">${formatNoteValue(variant.lowNote)}〜${formatNoteValue(variant.highNote)} ・ ${subtitle}</p><span class="suggestion-set-label">音域を比較する ›</span>
      </button>
    `;
  };

  const wideAlert = suggestion.lowKeep.severity === 'wideRange'
    ? `<p class="suggestion-alert">広音域：サビだけオク下も検討</p>`
    : '';

  return `
    <div id="detail-key-suggestion" class="suggestion-panel">
      <p class="suggestion-help">候補カードを押すと、音域ゲージの比較対象が切り替わります。登録キーへの保存は編集画面で行います。</p>
      <div class="suggestion-header"><p>推奨キー</p><div class="suggestion-ceilings" aria-label="快適上限">${choicesHtml}</div></div>
      <div class="range-gauge" aria-label="音域ゲージ">
        <div class="range-axis"><span style="left:${position(48)}%">mid1C</span><span style="left:${position(72)}%">hiC</span><span style="left:${position(84)}%">hihiC</span></div>
        <div class="range-thresholds"><i style="left:${position(48)}%"></i><i style="left:${position(72)}%"></i><i style="left:${position(84)}%"></i></div>
        ${rangeBar(currentRangeForSong(song).low, currentRangeForSong(song).high, 'is-muted', '現在')}
        ${rangeBar(selectedVariant.lowNote, selectedVariant.highNote, 'is-accent', '推奨')}
      </div>
      <div class="suggestion-choices">
        ${renderCard(suggestion.lowKeep)}
        ${renderCard(suggestion.highFocus)}
      </div>
      ${wideAlert}
    </div>
  `;
}

function currentRangeForSong(song) {
  const actual = getCurrentActualRange(song);
  return actual?.actualLow && actual?.actualHigh
    ? { low: actual.actualLow, high: actual.actualHigh }
    : { low: song.range?.low, high: maxNote(song.range?.high, song.range?.falsetto) };
}

export function renderAnalysisRequestPanel(app, song, label = 'PCで解析') {
  if (!song) return '';
  const songId = String(song.id);
  const pending = typeof app?.getActiveAnalysisRequestForSong === 'function'
    ? app.getActiveAnalysisRequestForSong(song)
    : null;
  if (pending) {
    const cancelling = app?.analysisRequestCancellingIds?.has(String(pending.id));
    return `<div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs font-bold text-amber-200">
      <div class="flex items-center gap-2 min-w-0">
        <i class="fa-solid fa-clock text-amber-300"></i>
        <span>解析待ち（PC起動時に自動解析）</span>
      </div>
      ${pending.id ? `<button type="button" data-action="cancel-analysis-request" data-request-id="${escapeHtml(pending.id)}"
              ${cancelling ? 'disabled' : ''}
              class="flex-shrink-0 px-2 py-1 rounded-lg border border-amber-400/40 text-[10px] font-bold text-amber-100 hover:bg-amber-500/20 disabled:opacity-60 disabled:cursor-not-allowed">
        ${cancelling ? 'キャンセル中...' : 'キャンセル'}
      </button>` : ''}
    </div>`;
  }
  const submitting = Boolean(
    app?.analysisRequestSubmittingIds?.has(songId) ||
    app?.analysisRequestInFlight?.has(songId)
  );
  const error = typeof app?.getAnalysisRequestError === 'function'
    ? app.getAnalysisRequestError(song.id)
    : (app?.analysisRequestError || '');
  const errorHtml = error
    ? `<p class="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-2.5 py-1.5">${escapeHtml(error)}</p>`
    : '';
  if (submitting) {
    return `<div class="space-y-1.5">
      <button type="button" data-action="request-analysis" data-song-id="${escapeHtml(song.id)}"
              disabled aria-busy="true"
              class="analysis-request-btn w-full py-2 px-3 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 opacity-60 cursor-not-allowed">
        <i class="fa-solid fa-spinner fa-spin text-[11px]"></i>
        <span>送信中...</span>
      </button>
      ${errorHtml}
    </div>`;
  }
  return `<div class="space-y-1.5">
    <button type="button" data-action="request-analysis" data-song-id="${escapeHtml(song.id)}"
            class="analysis-request-btn w-full py-2 px-3 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 active:scale-[0.98]">
      <i class="fa-solid fa-desktop text-[11px]"></i>
      <span>${escapeHtml(label)}</span>
    </button>
    ${errorHtml}
  </div>`;
}

export function renderAnalysisQueue(app) {
  const requests = (Array.isArray(app?.analysisRequests) ? app.analysisRequests : [])
    .filter(request => request && (request.status === 'pending' || request.status === 'processing'));
  if (!requests.length) return '';
  const rows = requests.map(request => {
    const id = String(request.id || '');
    const cancelling = app?.analysisRequestCancellingIds?.has(id);
    const isProcessing = request.status === 'processing';
    const statusLabel = isProcessing ? '解析中' : '解析待ち';
    return `<div class="flex items-center gap-2 px-3 py-2.5">
      <div class="min-w-0 flex-1">
        <p class="text-xs font-bold text-white truncate">${escapeHtml(request.title || '無題')}</p>
        <p class="text-[11px] text-indigo-300 truncate">${escapeHtml(request.artist || 'アーティスト未設定')} ・ ${statusLabel}</p>
      </div>
      ${isProcessing
        ? '<span class="flex-shrink-0 whitespace-nowrap text-[10px] font-bold px-2 py-1 rounded-lg bg-indigo-500/20 border border-indigo-500/30 text-indigo-200">解析中</span>'
        : `<button type="button" data-action="cancel-analysis-request" data-request-id="${escapeHtml(id)}"
                  ${cancelling ? 'disabled' : ''}
                  class="flex-shrink-0 whitespace-nowrap px-2.5 py-1.5 rounded-lg border border-rose-400/40 bg-rose-500/10 text-[11px] font-bold text-rose-200 hover:bg-rose-500/20 disabled:opacity-60 disabled:cursor-not-allowed">
            ${cancelling ? 'キャンセル中...' : 'キャンセル'}
          </button>`}
    </div>`;
  }).join('');
  const processingTitles = requests
    .filter(request => request.status === 'processing')
    .map(request => request.title || '無題');
  const processingLabel = processingTitles.length
    ? `（解析中: ${processingTitles.join('・')}）`
    : '';
  const expanded = Boolean(app?.analysisQueueExpanded);
  return `<details class="group rounded-2xl bg-slate-800/70 border border-slate-700/70 overflow-hidden" data-analysis-queue aria-label="解析待ちキュー"${expanded ? ' open' : ''}>
    <summary class="flex items-center gap-2 px-3 py-2 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
      <i class="fa-solid fa-list-check text-amber-300 text-xs flex-shrink-0"></i>
      <span class="min-w-0 flex-1 truncate text-xs font-bold text-slate-200">解析待ちキュー ${requests.length}件${processingLabel ? `<span class="text-indigo-300">${escapeHtml(processingLabel)}</span>` : ''}</span>
      <i class="fa-solid fa-chevron-down text-[10px] text-slate-400 transition-transform group-open:rotate-180 flex-shrink-0"></i>
    </summary>
    <div class="divide-y divide-slate-700/60 border-t border-slate-700/70">${rows}</div>
  </details>`;
}

export function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export function formatKeyVal(val) {
  const num = parseInt(val, 10);
  if (num > 0) return `+${num}`;
  if (num === 0) return `±0`;
  return `${num}`;
}

function formatKeyRangeLabel(minKey, maxKey) {
  if (minKey === maxKey) return formatKeyVal(minKey);
  return `${formatKeyVal(minKey)} 〜 ${formatKeyVal(maxKey)}`;
}

function formatNoteValue(note) {
  return note ? escapeHtml(note) : '—';
}

function getCurrentActualRange(song) {
  const range = song?.range && typeof song.range === 'object' ? song.range : null;
  const hasRange = !!(range && (range.low || range.high || range.falsetto));
  if (!hasRange) return null;

  const keys = Array.isArray(song.keys) ? song.keys : [];
  const primaryKey = keys.find(k => k && k.status === 'verified') || keys[0] || null;
  const primaryOctaveDown = Boolean(primaryKey?.octaveDown);
  const actual = primaryKey
    ? calcShiftedRange(range, primaryKey.value, primaryOctaveDown)
    : { low: range.low, high: range.high, falsetto: range.falsetto };
  const actualLow = actual?.low || null;
  const actualHigh = maxNote(actual?.high, actual?.falsetto);

  return {
    range,
    keys,
    primaryKey,
    primaryOctaveDown,
    actual,
    actualLow,
    actualHigh
  };
}

const MY_RANGE_FIT_META = {
  fit: { label: 'マイ音域内', icon: 'fa-circle-check', className: 'is-fit' },
  near: { label: '少し外れ', icon: 'fa-triangle-exclamation', className: 'is-near' },
  outside: { label: '大きく外れ', icon: 'fa-circle-xmark', className: 'is-out' }
};

function getMyRange(app) {
  return app?.myRange || DEFAULT_MY_RANGE;
}

function getMyRangeFitInfo(song, app) {
  const actual = getCurrentActualRange(song);
  if (!actual?.actualLow || !actual?.actualHigh) return null;
  const fit = classifyMyRangeFit(actual.actualLow, actual.actualHigh, getMyRange(app));
  if (!fit) return null;
  const meta = MY_RANGE_FIT_META[fit];
  return { fit, ...meta, actual };
}

function renderEstimatedBadge(song) {
  if (!isEstimatedRange(song)) return '';
  return '<span class="estimated-badge" title="解析による推定値">推定</span>';
}

export function updateActiveIndexLabel(app) {
  const label = document.getElementById('active-index-label');
  if (!label) return;
  const count = app.filterStatus.size + app.filterGyou.size + (app.filterArtist ? 1 : 0) + (app.filterWantToSing ? 1 : 0) + (app.filterFindKey ? 1 : 0);
  if (count === 0) {
    label.textContent = '';
  } else {
    label.textContent = ` (${count})`;
  }
}

export function updateFilterUI(app) {
  STATUS_KEYS.forEach(st => {
    const btn = document.getElementById(`btn-status-${st}`);
    if (btn) {
      if (app.filterStatus.has(st)) {
        btn.className = `flex-1 py-1.5 rounded-xl border text-xs font-bold transition-all ${getStatusDefinition(st).filterActiveClass}`;
      } else {
        btn.className = "flex-1 py-1.5 rounded-xl bg-slate-700 border border-slate-600 text-xs font-bold transition-all text-slate-300 hover:bg-slate-600";
      }
    }
  });

  GYOU_FILTERS.forEach(g => {
    const btn = document.getElementById(`gyou-btn-${g}`);
    if (btn) {
      if (app.filterGyou.has(g)) {
        btn.className = `gyou-btn py-1.5 bg-indigo-600 border border-indigo-500 text-white rounded-xl font-bold transition-all shadow ${g === '他' ? 'text-[10px]' : ''}`;
      } else {
        btn.className = `gyou-btn py-1.5 bg-slate-700/80 border border-slate-600/50 hover:bg-slate-600 rounded-xl transition-all text-slate-300 ${g === '他' ? 'text-[10px]' : ''}`;
      }
    }
  });

  const btnWant = document.getElementById('btn-filter-want');
  if (btnWant) {
    if (app.filterWantToSing) {
      btnWant.className = "py-1.5 px-3 rounded-xl bg-amber-500 text-slate-950 border border-amber-400 text-xs font-bold transition-all flex items-center justify-center gap-1.5 shadow";
      btnWant.querySelector('i')?.classList.replace('text-amber-400', 'text-slate-950');
    } else {
      btnWant.className = "py-1.5 px-3 rounded-xl bg-slate-700 border border-slate-600 text-xs font-bold transition-all text-slate-300 flex items-center justify-center gap-1.5 hover:bg-slate-600";
      btnWant.querySelector('i')?.classList.replace('text-slate-950', 'text-amber-400');
    }
  }

  const btnFindKey = document.getElementById('btn-filter-findkey');
  if (btnFindKey) {
    if (app.filterFindKey) {
      btnFindKey.className = "py-1.5 px-3 rounded-xl bg-indigo-600 text-white border border-indigo-500 text-xs font-bold transition-all flex items-center justify-center gap-1.5 shadow";
    } else {
      btnFindKey.className = "py-1.5 px-3 rounded-xl bg-slate-700 border border-slate-600 text-xs font-bold transition-all text-slate-300 flex items-center justify-center gap-1.5 hover:bg-slate-600";
    }
  }

  updateActiveIndexLabel(app);
  const summary = document.getElementById('filter-summary');
  if (summary) {
    const parts = [];
    if (app.filterStatus.size) parts.push([...app.filterStatus].map(key => getStatusDefinition(key).label).join('・'));
    if (app.filterWantToSing) parts.push('後で歌う');
    if (app.filterFindKey) parts.push('キーを探す');
    if (app.filterGyou.size) parts.push(`${app.indexType === 'artist' ? 'アーティスト' : '曲名'}: ${[...app.filterGyou].join('・')}`);
    if (app.filterArtist) parts.push(`アーティスト: ${app.filterArtist}`);
    summary.textContent = parts.length ? `選択中: ${parts.join(' / ')}` : '条件なし（全て表示）';
    summary.classList.toggle('hidden', parts.length === 0);
  }
}

export function renderList(app) {
  const container = document.getElementById('song-list-container');
  const emptyState = document.getElementById('empty-state');
  const countEl = document.getElementById('song-count');

  const clearBtn = document.getElementById('clear-search-btn');
  if (clearBtn) {
    if (app.searchQuery.length > 0) clearBtn.classList.remove('hidden');
    else clearBtn.classList.add('hidden');
  }

  const artistBanner = document.getElementById('artist-filter-banner');
  const artistNameEl = document.getElementById('artist-filter-name');
  if (artistBanner && artistNameEl) {
    if (app.filterArtist) {
      artistNameEl.textContent = app.filterArtist;
      artistBanner.classList.remove('hidden');
      artistBanner.classList.add('flex');
    } else {
      artistBanner.classList.add('hidden');
      artistBanner.classList.remove('flex');
    }
  }

  // 絞り込みボタンUIの状態復元
  updateFilterUI(app);

  const sortSelect = document.getElementById('sort-select');
  if (sortSelect && sortSelect.value !== app.sortBy) {
    sortSelect.value = app.sortBy;
  }

  if (app.loadError) {
    container.innerHTML = '';
    countEl.textContent = '—';
    emptyState.classList.remove('hidden');
    document.getElementById('empty-state-msg').textContent = `曲データを読み込めませんでした。${app.loadError}`;
    const actions = document.getElementById('empty-state-actions');
    if (actions) actions.innerHTML = '<button type="button" data-action="retry-load-songs" class="min-h-[44px] px-4 rounded-xl bg-indigo-600 text-white text-sm font-bold">再読み込み</button>';
    return;
  }
  const queueContainer = document.getElementById('analysis-queue-container');
  if (queueContainer) queueContainer.innerHTML = renderAnalysisQueue(app);

  const filtered = app.getFilteredAndSortedSongs();
  countEl.textContent = filtered.length;

  if (filtered.length === 0) {
    container.innerHTML = '';
    emptyState.classList.remove('hidden');
    const actions = document.getElementById('empty-state-actions');
    const noSongs = (app.songs || []).length === 0;
    document.getElementById('empty-state-msg').textContent = noSongs ? '曲がまだ登録されていません' : '該当する曲が見つかりません';
    if (actions) actions.innerHTML = noSongs
      ? '<button type="button" data-action="open-add-form" class="min-h-[44px] px-4 rounded-xl bg-indigo-600 text-white text-sm font-bold">曲を追加</button><button type="button" data-action="open-bulk-import" class="min-h-[44px] px-4 rounded-xl bg-white border border-slate-300 text-slate-800 text-sm font-bold">JSONをインポート</button>'
      : '<button type="button" data-action="clear-search" class="min-h-[44px] px-4 rounded-xl bg-white border border-slate-300 text-slate-800 text-sm font-bold">検索をクリア</button><button type="button" data-action="reset-filters" class="min-h-[44px] px-4 rounded-xl bg-indigo-600 text-white text-sm font-bold">条件をクリア</button>';
    return;
  }

  emptyState.classList.add('hidden');

  container.innerHTML = filtered.map(song => {
    const keysFormatted = (song.keys || []).map(k => {
      const st = getStatusDefinition(k.status);
      return `<span class="inline-flex items-center space-x-1 text-base font-bold text-white bg-slate-900/80 px-2.5 py-1 rounded-lg border border-slate-700/80">
        <span>キー ${formatKeyVal(k.value)} <small class="key-origin">（原曲比）</small></span>
        ${k.octaveDown ? '<span class="text-[10px] text-amber-300">オク下</span>' : ''}
        <span class="${st.textClass} text-xs ml-0.5">${st.symbol} ${st.label}</span>
      </span>`;
    }).join(' ');

    const actualRange = getCurrentActualRange(song);
    const fitInfo = getMyRangeFitInfo(song, app);
    const myRange = getMyRange(app);
    const actualRangeLabel = actualRange?.actualLow && actualRange?.actualHigh
      ? `<p class="text-xs font-medium text-slate-400 whitespace-nowrap leading-tight mt-1${fitInfo ? ` my-range-pill ${fitInfo.className}` : ''}"${fitInfo ? ` title="マイ音域目安: ${escapeHtml(myRange.low)} 〜 ${escapeHtml(myRange.high)}"` : ''}>${formatNoteValue(actualRange.actualLow)} 〜 ${formatNoteValue(actualRange.actualHigh)}${renderEstimatedBadge(song)}${fitInfo ? ` <i class="fa-solid ${fitInfo.icon} my-range-fit-icon" title="${fitInfo.label}" aria-label="${fitInfo.label}"></i>` : ''}</p>`
      : '';

    return `
      <div data-action="open-detail" data-song-id="${escapeHtml(song.id)}"
           class="p-3.5 bg-slate-800/90 hover:bg-slate-700/80 border border-slate-700/80 rounded-2xl shadow-sm transition-all cursor-pointer grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2.5 active:scale-[0.99] text-left${fitInfo ? ` my-range-card ${fitInfo.className}` : ''}">
        <div class="space-y-0.5 min-w-0 text-left">
          <div class="flex items-center gap-1.5 flex-wrap">
            <h3 class="min-w-0 max-w-full font-bold text-slate-100 text-base leading-snug truncate text-left">${escapeHtml(song.title)}</h3>
            ${song.wantToSing ? `<span class="text-[10px] font-bold text-amber-300 bg-amber-500/20 border border-amber-500/30 px-1.5 py-0.5 rounded flex items-center gap-0.5 flex-shrink-0"><i class="fa-solid fa-bookmark text-[9px]"></i>後で歌う</span>` : ''}
            ${song.findKey ? `<span class="text-[10px] font-bold text-indigo-300 bg-indigo-500/20 border border-indigo-500/30 px-1.5 py-0.5 rounded flex items-center gap-0.5 flex-shrink-0"><i class="fa-solid fa-key text-[9px]"></i>キー探す</span>` : ''}
            ${song.score !== null && song.score !== undefined && Number.isFinite(Number(song.score)) ? `<span class="text-[10px] font-bold text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded flex-shrink-0">${escapeHtml(String(song.score))}点</span>` : ''}
          </div>
          ${song.artist ? `<p class="min-w-0 text-xs text-indigo-400 font-medium truncate text-left">${escapeHtml(song.artist)}</p>` : ''}
        </div>
        <div class="min-w-0 max-w-full flex-shrink-0 text-right">
          <div class="flex flex-wrap items-center gap-1.5 justify-end">
            ${keysFormatted || '<span class="text-xs text-slate-500">キー未設定</span>'}
          </div>
          ${actualRangeLabel}
        </div>
        <span class="card-chevron" aria-hidden="true">›</span>
      </div>
    `;
  }).join('');
}

export function renderDetail(app) {
  const song = app.songs.find(s => s.id === app.selectedSongId);
  if (!song) {
    app.navigate('list', null, false);
    return;
  }

  document.getElementById('detail-title').textContent = song.title;

  const artistEl = document.getElementById('detail-artist');
  if (song.artist && song.artist.trim()) {
    artistEl.innerHTML = `アーティスト：<button type="button" data-action="filter-artist" data-artist="${escapeHtml(song.artist)}" class="underline hover:text-indigo-300 transition-colors font-bold cursor-pointer">${escapeHtml(song.artist)}</button>`;
  } else {
    artistEl.textContent = '';
  }

  renderDetailWantToSingBtn(song.wantToSing);

  const findKeyBadge = document.getElementById('detail-findkey-badge');
  if (song.findKey) {
    findKeyBadge.classList.remove('hidden');
  } else {
    findKeyBadge.classList.add('hidden');
  }

  const keysContainer = document.getElementById('detail-keys-container');
  if (!song.keys || song.keys.length === 0) {
    keysContainer.innerHTML = `<label class="flex items-center gap-2 px-3 py-2 rounded-xl bg-emerald-950/40 border border-emerald-700/40 text-xs text-emerald-100"><input type="checkbox" data-action="toggle-detail-baseline" ${song.isBaseline === true ? 'checked' : ''} class="accent-emerald-500">マイ音域の基準に含める</label><p class="text-xs text-slate-500">登録キーはありません</p>`;
  } else {
    keysContainer.innerHTML = `<label class="flex items-center gap-2 px-3 py-2 rounded-xl bg-emerald-950/40 border border-emerald-700/40 text-xs text-emerald-100"><input type="checkbox" data-action="toggle-detail-baseline" ${song.isBaseline === true ? 'checked' : ''} class="accent-emerald-500">マイ音域の基準に含める</label>` + song.keys.map((k, index) => {
      const st = getStatusDefinition(k.status);
      const octaveDown = Boolean(k.octaveDown);
      return `
        <div class="p-3.5 bg-slate-800/90 rounded-xl border border-slate-700/80 space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center space-x-2 flex-wrap min-w-0">
              <span class="text-xl font-bold text-white px-3 py-1 rounded-lg bg-slate-900 border border-slate-700">
                ${formatKeyVal(k.value)}
              </span>
              <span class="text-xs font-bold ${st.textClass} bg-slate-900/80 px-2.5 py-1 rounded-lg border border-slate-800">
                ${st.symbol} ${st.label}
              </span>
              ${octaveDown ? '<span class="text-[11px] font-bold px-2.5 py-1 rounded-lg border bg-amber-500/20 text-amber-300 border-amber-500/40"><i class="fa-solid fa-arrow-down text-[9px] mr-0.5"></i>オク下</span>' : ''}
            </div>
          </div>
          ${k.memo ? `<div class="text-xs text-slate-300 truncate bg-slate-900/60 px-2.5 py-1 rounded-lg border border-slate-800">${escapeHtml(k.memo)}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  const rangeContainer = document.getElementById('detail-range-container');
  if (rangeContainer) {
    const current = getCurrentActualRange(song);

    if (!current) {
      rangeContainer.innerHTML = `
        <div class="p-3.5 bg-slate-800/90 rounded-xl border border-slate-700/80 space-y-2.5">
          <p class="text-xs text-slate-500">原曲音域は未登録です</p>
          <button type="button" data-action="open-analysis-song-detail" data-song-id="${escapeHtml(song.id)}"
                  class="w-full py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold border border-slate-700 active:scale-[0.98] transition-all">
            <i class="fa-solid fa-sliders mr-1"></i>原曲音域を手動設定
          </button>
          ${renderAnalysisRequestPanel(app, song)}
        </div>
      `;
    } else {
      const { range, primaryKey, primaryOctaveDown, actualLow, actualHigh } = current;
      const fitInfo = getMyRangeFitInfo(song, app);
      const myRange = getMyRange(app);
      const fitBadge = fitInfo
        ? `<span class="my-range-badge ${fitInfo.className}" title="目安: マイ音域 ${escapeHtml(myRange.low)} 〜 ${escapeHtml(myRange.high)}"><i class="fa-solid ${fitInfo.icon}" aria-hidden="true"></i>${fitInfo.label}</span>`
        : '';
      const toneClass = fitInfo ? `my-range-tone ${fitInfo.className}` : '';
      const originalLow = formatNoteValue(range.low);
      const originalHigh = formatNoteValue(maxNote(range.high, range.falsetto));
      const keyLabel = primaryKey
        ? `キー ${formatKeyVal(primaryKey.value)}${primaryOctaveDown ? ' / オク下' : ''}`
        : 'キー未設定';
      const scoreChip = song.score !== null && song.score !== undefined && Number.isFinite(Number(song.score))
        ? `<span class="text-[10px] font-bold text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded">最高 ${escapeHtml(String(song.score))}点</span>`
        : '';

      const suggestionHtml = renderKeySuggestionCard(song, app);

      rangeContainer.innerHTML = `
        <div class="p-3.5 bg-slate-800/90 rounded-xl border border-slate-700/80 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 flex-wrap">
              <p class="text-[11px] font-bold text-emerald-300">現在の実音域</p>
              ${fitBadge}
            </div>
            <div class="flex items-center gap-1.5">
              <span class="text-[10px] px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-slate-300 font-bold">${escapeHtml(keyLabel)}</span>
              ${scoreChip}
            </div>
          </div>
          <div class="grid grid-cols-2 gap-2 text-center">
            <div class="bg-slate-900/70 rounded-lg p-2.5 border border-slate-800">
              <p class="text-[10px] text-slate-500 font-bold">最低</p>
              <p class="text-3xl font-black text-slate-100 mt-1 leading-none tracking-tight ${toneClass}">${formatNoteValue(actualLow)}</p>
            </div>
            <div class="bg-slate-900/70 rounded-lg p-2.5 border border-slate-800">
              <p class="text-[10px] text-slate-500 font-bold">最高音</p>
              <p class="text-3xl font-black text-slate-100 mt-1 leading-none tracking-tight ${toneClass}">${formatNoteValue(actualHigh)}</p>
            </div>
          </div>
          <p class="text-sm font-semibold text-slate-300 pt-0.5">原曲音域（±0）: <span class="text-slate-50 font-bold">${originalLow} 〜 ${originalHigh}</span>${renderEstimatedBadge(song)}</p>
          <button type="button" data-action="open-analysis-song-detail" data-song-id="${escapeHtml(song.id)}"
                  class="w-full py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold border border-slate-700 active:scale-[0.98] transition-all">
            <i class="fa-solid fa-sliders mr-1"></i>原曲音域を編集 / 再解析
          </button>
        </div>
        ${suggestionHtml}
        ${renderAnalysisRequestPanel(app, song, 'PCで再解析')}
      `;
    }
  }

  const memoEl = document.getElementById('detail-memo');
  const memoWrap = document.getElementById('detail-memo-wrap');
  const memoEmpty = document.getElementById('detail-memo-empty');
  if (song.memo && song.memo.trim()) {
    memoEl.textContent = song.memo;
    memoEl.classList.remove('text-slate-500', 'italic');
    memoWrap?.classList.remove('hidden'); memoEmpty?.classList.add('hidden');
  } else {
    memoEl.textContent = ''; memoWrap?.classList.add('hidden'); memoEmpty?.classList.remove('hidden');
  }

  const ytContainer = document.getElementById('detail-youtube-container');
  if (!song.youtube || song.youtube.length === 0) {
    ytContainer.innerHTML = ''; document.getElementById('detail-youtube-empty')?.classList.remove('hidden');
  } else {
    document.getElementById('detail-youtube-empty')?.classList.add('hidden');
    ytContainer.innerHTML = song.youtube.map(yt => {
      const isNico = yt.service === 'nicovideo';
      const iconClass = isNico ? 'fa-solid fa-tv text-cyan-400' : 'fa-brands fa-youtube text-rose-500';
      const badgeLabel = isNico ? 'ニコニコ' : 'YouTube';
      const badgeColor = isNico ? 'bg-cyan-500/10 text-cyan-300 border-cyan-500/30' : 'bg-rose-500/10 text-rose-300 border-rose-500/30';

      return `
        <div class="p-3 bg-slate-800/80 rounded-xl border border-slate-700 flex items-center justify-between">
          <div class="flex items-center space-x-2.5 min-w-0 pr-2">
            <i class="${iconClass} text-lg flex-shrink-0"></i>
            <div class="min-w-0">
              <span class="text-xs font-bold px-2 py-0.5 rounded border ${badgeColor} inline-block mb-0.5">${badgeLabel}</span>
              <p class="text-xs font-medium text-slate-200 truncate">${escapeHtml(yt.title || song.title + " 参考歌唱")}</p>
            </div>
          </div>
          <a href="${escapeHtml(yt.url)}" target="_blank" rel="noopener noreferrer"
             class="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-slate-100 rounded-lg text-xs font-bold flex items-center flex-shrink-0 transition-colors">
            開く <i class="fa-solid fa-arrow-up-right-from-square ml-1 text-[10px]"></i>
          </a>
        </div>
      `;
    }).join('');
  }
}

export function renderDetailWantToSingBtn(isWant) {
  const btn = document.getElementById('detail-want-to-sing-btn');
  if (!btn) return;
  if (isWant) {
    btn.className = "flex-shrink-0 px-3 py-1.5 rounded-xl bg-amber-500 text-slate-950 border border-amber-400 text-xs font-bold flex items-center gap-1.5 shadow transition-all active:scale-95";
    btn.setAttribute('aria-pressed', 'true');
    btn.innerHTML = `<i class="fa-solid fa-bookmark"></i><span>後で歌う</span>`;
  } else {
    btn.className = "flex-shrink-0 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 border border-slate-700 text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95";
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = `<i class="fa-regular fa-bookmark"></i><span>後で歌う</span>`;
  }
}

export function renderFormFindKey(app) {
  const btn = document.getElementById('form-findkey-btn');
  if (!btn) return;
  if (app.formFindKey) {
    btn.className = "w-full py-2.5 px-4 rounded-xl text-xs font-bold bg-indigo-600 text-white border border-indigo-500 shadow-md transition-all active:scale-[0.98] flex items-center justify-center gap-2";
  } else {
    btn.className = "w-full py-2.5 px-4 rounded-xl text-xs font-bold bg-slate-800 text-slate-300 border border-slate-700 hover:bg-slate-700 transition-all active:scale-[0.98] flex items-center justify-center gap-2";
  }
}

export function renderFormKeys(app) {
  const container = document.getElementById('form-keys-list');
  document.getElementById('form-keys-count').textContent = app.formKeys.length;

  if (app.formKeys.length === 0) {
    container.innerHTML = `<p class="text-xs text-slate-500 text-center py-2">キー設定はありません（キー未設定で保存できます）</p>`;
    return;
  }

  container.innerHTML = app.formKeys.map((k, index) => `
    <div class="p-3 bg-slate-800 rounded-xl border border-slate-700 space-y-2.5">
      <div class="flex items-center justify-between">
        <div class="flex items-center space-x-1.5">
          <button type="button" data-action="form-key-decrement" data-index="${index}" class="w-8 h-8 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 font-bold flex items-center justify-center active:scale-95">
            -
          </button>
          <input type="number" min="-7" max="7" value="${k.value}"
                 data-change-action="set-form-key-value" data-index="${index}"
                 class="w-14 h-8 text-center bg-slate-900 border border-slate-700 text-white font-bold rounded-lg text-sm focus:outline-none">
          <button type="button" data-action="form-key-increment" data-index="${index}" class="w-8 h-8 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 font-bold flex items-center justify-center active:scale-95">
            +
          </button>
        </div>

        <div class="flex items-center space-x-1 bg-slate-900 p-1 rounded-lg border border-slate-700">
          ${STATUS_KEYS.map(statusKey => {
            const def = getStatusDefinition(statusKey);
            const activeClass = k.status === statusKey ? def.formActiveClass : 'text-slate-400 hover:text-white';
            return `<button type="button" data-action="form-key-status" data-index="${index}" data-status="${statusKey}"
                            class="px-2 py-1 rounded text-xs font-bold transition-colors ${activeClass}">
                      ${def.symbol} ${def.label}
                    </button>`;
          }).join('')}
        </div>

        <button type="button" data-action="remove-form-key" data-index="${index}" class="text-rose-700 hover:text-rose-800 px-2 py-1 rounded-lg border border-rose-200 text-xs font-bold">
          <i class="fa-solid fa-trash-can mr-1"></i>削除
        </button>
      </div>

      <div class="flex items-center gap-2">
        <button type="button" data-action="form-key-octave" data-index="${index}"
                class="flex-shrink-0 px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-colors ${k.octaveDown ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-white'}">
          <i class="fa-solid fa-arrow-down text-[9px] mr-0.5"></i>オク下
        </button>
        <input type="text" value="${escapeHtml(k.memo || '')}" placeholder="このキーの個別メモ (例: 裏声メイン, 通常など)"
               data-input-action="set-form-key-memo" data-index="${index}"
               class="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none">
      </div>
    </div>
  `).join('');
}

export function renderFormYouTube(app) {
  const container = document.getElementById('form-yt-list');
  container.innerHTML = app.formYouTube.map((yt, idx) => `
    <div class="flex items-center justify-between p-2 bg-slate-800 rounded-lg border border-slate-700 text-xs">
      <span class="truncate text-slate-300 max-w-[220px] font-mono">${escapeHtml(yt.url)}</span>
      <button type="button" data-action="remove-form-youtube" data-index="${idx}" class="text-rose-400 hover:text-rose-300 ml-2 p-1">
        <i class="fa-solid fa-xmark"></i>
      </button>
    </div>
  `).join('');
}

function renderMyRangeSettings(app) {
  const myRange = getMyRange(app);
  return `<section class="rounded-2xl bg-slate-800/70 border border-slate-700/70 p-3 space-y-2" aria-label="マイ音域設定">
    <div class="flex items-center justify-between gap-2">
      <h4 class="text-xs font-bold text-slate-200">マイ音域（色付けの目安）</h4>
      <span class="text-[10px] text-slate-500">初期値 mid1C 〜 hiC</span>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <label class="space-y-1">
        <span class="block text-[10px] font-bold text-slate-400">最低音</span>
        <select data-change-action="set-my-range" data-field="low" class="w-full px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 text-xs font-bold">${buildNoteOptions(myRange.low, false)}</select>
      </label>
      <label class="space-y-1">
        <span class="block text-[10px] font-bold text-slate-400">最高音</span>
        <select data-change-action="set-my-range" data-field="high" class="w-full px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 text-xs font-bold">${buildNoteOptions(myRange.high, false)}</select>
      </label>
    </div>
    <p class="text-[10px] text-slate-500 leading-relaxed">一覧・詳細の実音域が範囲内なら緑、±2半音までは黄、それ以上は赤で目安表示します。</p>
  </section>`;
}

export function renderVocalRangeModal(app) {
  const container = document.getElementById('vocal-range-content');
  if (!container) return;

  const activeFilter = app.vocalRangeFilter || 'all';
  const scoreThreshold = ['86', '88', '90'].includes(activeFilter) ? Number(activeFilter) : null;
  const { registered, unregistered, rangeMissing, baselineOff } = partitionSongsByBaselineRegistration(app.songs || []);
  const totalSongs = (app.songs || []).length;
  const analysis = analyzeUserVocalRange(app.songs, scoreThreshold);
  const filterOptions = [
    ['all', '全曲'],
    ['registered', '登録曲'],
    ['unregistered', '未登録'],
    ['86', '86点以上'],
    ['88', '88点以上'],
    ['90', '90点以上']
  ];
  const filtersHtml = filterOptions.map(([value, label]) => {
    const active = activeFilter === value;
    return `<button type="button" data-action="set-vocal-range-filter" data-filter="${value}" aria-pressed="${active}" class="whitespace-nowrap px-2.5 py-1.5 rounded-lg border text-[11px] font-bold ${active ? 'bg-emerald-700 text-white border-emerald-600' : 'bg-slate-800 text-slate-800 border-slate-700'}">${label}</button>`;
  }).join('');

  const queueHtml = renderAnalysisQueue(app);
  const myRangeHtml = renderMyRangeSettings(app);

  if (activeFilter === 'unregistered') {
    container.innerHTML = `
      ${queueHtml}
      ${myRangeHtml}
      <div class="flex gap-1.5 overflow-x-auto">${filtersHtml}</div>
      ${renderUnregisteredSongs(unregistered, totalSongs, {
        rangeMissingCount: rangeMissing.length,
        baselineOffCount: baselineOff.length
      })}
    `;
    return;
  }

  if (analysis.sampleCount === 0) {
    container.innerHTML = `
      ${queueHtml}
      ${myRangeHtml}
      <div class="flex gap-1.5 overflow-x-auto">${filtersHtml}</div>
      <div class="text-center py-10 space-y-2 text-slate-500">
        <i class="fa-solid fa-chart-simple text-3xl"></i>
        <p class="text-sm">分析できるデータがありません</p>
        <p class="text-xs leading-relaxed">原曲音域が登録された曲に、歌唱状態「歌える」のキー設定を追加すると<br>ここにマイ音域が表示されます。</p>
      </div>
    `;
    return;
  }

  const selected = app.vocalAnalysisSelected || { kind: 'low', midi: null };
  const listSort = app.vocalRangeListSort || 'high';

  container.innerHTML = `
    ${queueHtml}
    ${myRangeHtml}
    <div class="flex gap-1.5 overflow-x-auto">${filtersHtml}</div>
    ${renderVocalRangeSummary(analysis, { registeredCount: registered.length, totalCount: totalSongs })}
    ${renderOctaveDistribution(analysis.distribution || [])}

    ${renderVocalAnalysisChart(analysis.histograms?.low || {rows:[], totalSongs:0}, analysis.histograms?.high || {rows:[], totalSongs:0}, selected)}
    ${renderVocalRangeAllSongs(analysis.entries || [], listSort)}
  `;
}

export function renderUnregisteredSongs(songs, totalCount, counts = {}) {
  const sorted = [...songs].sort((a, b) => {
    const titleCmp = String(a.titleReading || a.title || '').localeCompare(String(b.titleReading || b.title || ''), 'ja');
    return titleCmp || String(a.title || '').localeCompare(String(b.title || ''), 'ja');
  });
  const rangeMissingCount = Number.isFinite(counts.rangeMissingCount)
    ? counts.rangeMissingCount
    : songs.filter(song => !hasRegisteredRange(song)).length;
  const baselineOffCount = Number.isFinite(counts.baselineOffCount)
    ? counts.baselineOffCount
    : songs.filter(song => hasRegisteredRange(song)).length;
  const rows = sorted.map(song => {
    const right = hasRegisteredRange(song)
      ? `<div class="flex-shrink-0 flex flex-col items-end gap-1">
           <span class="range-excluded-value whitespace-nowrap text-xs font-bold">${formatNoteValue(song.range.low)} 〜 ${formatNoteValue(maxNote(song.range.high, song.range.falsetto))}${renderEstimatedBadge(song)}</span>
           <span class="range-excluded-badge whitespace-nowrap text-[10px] font-bold px-1.5 py-0.5 rounded">基準外</span>
         </div>`
      : `<span class="flex-shrink-0 whitespace-nowrap text-[11px] font-bold text-slate-700">音域未登録</span>`;
    return `
    <div role="button" tabindex="0" data-action="open-analysis-song-detail" data-song-id="${escapeHtml(song.id)}" class="flex items-center gap-2 px-3 py-2.5 hover:bg-slate-800/70 transition-colors cursor-pointer">
      <div class="min-w-0 flex-1">
        <p class="text-sm font-bold text-white truncate">${escapeHtml(song.title || '無題')}</p>
        <p class="text-xs text-indigo-300 truncate">${escapeHtml(song.artist || 'アーティスト未設定')}</p>
      </div>
      ${right}
    </div>`;
  }).join('');
  return `<section class="rounded-2xl bg-slate-800/70 border border-slate-700/70 overflow-hidden">
    <div class="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-700/70 flex-wrap">
      <h4 class="text-sm font-bold text-slate-200 whitespace-nowrap">未登録の曲</h4>
      <div class="text-xs text-slate-700 whitespace-nowrap">
        <span>未登録 ${songs.length}曲 / 全${totalCount}曲</span>
        <span class="block text-[10px] text-slate-700">音域なし ${rangeMissingCount}曲・基準外 ${baselineOffCount}曲</span>
      </div>
    </div>
    ${rows ? `<div class="divide-y divide-slate-800">${rows}</div>` : '<p class="px-3 py-6 text-center text-xs text-slate-500">未登録の曲はありません</p>'}
  </section>`;
}

function renderVocalRangeSummary(analysis, counts = {}) {
  const lowNote = analysis.practicalLow?.note || analysis.stableLow?.note || analysis.minLow?.note || '—';
  const highNote = analysis.frequentHigh?.note || analysis.stableHigh?.note || analysis.medianHigh?.note || '—';
  const frequentHigh = analysis.frequentHigh?.note || '—';
  const comfortHigh = analysis.stableHigh?.note || '—';
  const maxReach = analysis.maxReach?.note || analysis.maxHigh?.note || '—';
  const countLabel = Number.isFinite(counts.registeredCount) && Number.isFinite(counts.totalCount)
    ? `登録 ${counts.registeredCount}曲 / 全${counts.totalCount}曲`
    : `${analysis.songCount ?? 0}曲 / ${analysis.sampleCount}件`;
  return `<div class="rounded-2xl bg-emerald-500/10 border border-emerald-500/30 p-3.5 space-y-2">
    <div class="flex items-center justify-between gap-2">
      <p class="text-[11px] font-bold text-emerald-300">集計データから算出したマイ音域</p>
      <span class="text-[10px] text-slate-700 whitespace-nowrap">${countLabel}</span>
    </div>
    <div class="space-y-0.5">
      <p class="text-[10px] font-bold text-emerald-200/70">最頻/快適レンジ</p>
      <p class="text-2xl font-black text-white tracking-tight leading-tight">${escapeHtml(lowNote)} <span class="text-emerald-400 font-bold">〜</span> ${escapeHtml(highNote)}</p>
    </div>
    <div class="grid grid-cols-3 gap-1.5 text-center">
      <div class="rounded-lg bg-slate-900/60 border border-slate-800 px-1.5 py-1.5">
        <p class="text-[9px] text-slate-500 font-bold">最頻上限</p>
        <p class="text-xs font-bold text-emerald-200 mt-0.5 truncate">${escapeHtml(frequentHigh)}</p>
      </div>
      <div class="rounded-lg bg-slate-900/60 border border-slate-800 px-1.5 py-1.5">
        <p class="text-[9px] text-slate-500 font-bold">快適上限</p>
        <p class="text-xs font-bold text-emerald-200 mt-0.5 truncate">${escapeHtml(comfortHigh)}</p>
      </div>
      <div class="rounded-lg bg-slate-900/60 border border-slate-800 px-1.5 py-1.5">
        <p class="text-[9px] text-slate-500 font-bold">最大到達</p>
        <p class="text-xs font-bold text-slate-300 mt-0.5 truncate">${escapeHtml(maxReach)}</p>
      </div>
    </div>
  </div>`;
}

function renderVocalRangeAllSongs(entries, sort) {
  const sorted = [...entries].sort((a, b) => {
    if (sort === 'low') return a.lowMidi - b.lowMidi || a.highMidi - b.highMidi;
    if (sort === 'width') return (b.highMidi - b.lowMidi) - (a.highMidi - a.lowMidi);
    if (sort === 'title') return String(a.titleReading || a.title || '').localeCompare(String(b.titleReading || b.title || ''), 'ja');
    return b.highMidi - a.highMidi || b.lowMidi - a.lowMidi;
  });
  const options = [
    ['high', '実音高い順'], ['low', '実音低い順'], ['width', '音域が広い順'], ['title', '曲名順']
  ].map(([value, label]) => `<option value="${value}" ${sort === value ? 'selected' : ''}>${label}</option>`).join('');
  return `<section class="rounded-2xl bg-slate-800/70 border border-slate-700/70 overflow-hidden">
    <div class="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-700/70">
      <h4 class="text-sm font-bold text-slate-200 whitespace-nowrap">集計対象曲</h4>
      <select data-change-action="set-vocal-range-list-sort" aria-label="集計対象曲の並び順" class="min-w-0 max-w-[62%] px-2.5 py-1.5 rounded-md bg-slate-900 border border-slate-700 text-xs text-slate-200">${options}</select>
    </div>
    <div class="divide-y divide-slate-800">${sorted.map(entry => {
      const keyLabel = formatKeyVal(entry.keyValue);
      return `<div role="button" tabindex="0" data-action="open-analysis-song-detail" data-song-id="${escapeHtml(entry.songId)}" class="flex items-center gap-2 px-3 py-2.5 hover:bg-slate-800/70 transition-colors cursor-pointer">
        <div class="min-w-0 flex-1">
          <p class="text-sm font-bold text-white truncate">${escapeHtml(entry.title || '無題')}</p>
          <p class="text-xs text-indigo-300 truncate">${escapeHtml(entry.artist || 'アーティスト未設定')}</p>
        </div>
        <div class="flex-shrink-0 flex flex-col items-end gap-1">
          <p class="whitespace-nowrap text-xs font-bold text-slate-100">${escapeHtml(entry.lowNote || '—')} 〜 ${escapeHtml(entry.highNote || '—')}</p>
          <div class="flex items-center gap-1">
            <span class="whitespace-nowrap px-2 py-1 rounded-md bg-slate-900 border border-slate-700 text-[11px] font-bold text-indigo-300">キー ${escapeHtml(keyLabel)}</span>
            ${entry.octaveDown ? '<span class="whitespace-nowrap px-2 py-1 rounded-md border text-[11px] font-bold bg-amber-500/20 text-amber-300 border-amber-500/40"><i class="fa-solid fa-arrow-down text-[9px] mr-0.5"></i>オク下</span>' : ''}
          </div>
        </div>
      </div>`;
    }).join('')}</div>
  </section>`;
}

function renderOctaveDistribution(distribution) {
  const max = Math.max(1, ...distribution.map(item => item.count));
  return `<div class="rounded-2xl bg-slate-800/70 border border-slate-700/70 p-3 space-y-2.5">
    <h4 class="text-xs font-bold text-slate-300">オクターブ帯域別</h4>
    <div class="space-y-2">${distribution.map(item => `<div class="flex items-center gap-2 text-xs">
      <span class="w-11 flex-shrink-0 whitespace-nowrap text-slate-400 font-bold">${escapeHtml(item.zone)}</span>
      <div class="h-2.5 flex-1 rounded-full bg-slate-900 overflow-hidden"><div class="h-full rounded-full bg-emerald-500" style="width:${item.count ? Math.max(3, item.count / max * 100) : 0}%"></div></div>
      <span class="w-12 flex-shrink-0 whitespace-nowrap text-right text-slate-300">${item.count}曲</span>
    </div>`).join('')}</div>
  </div>`;
}

function renderAnalysisSongList(row) {
  const entries = [...(row.entries || [])].sort((a, b) =>
    String(a.title || '').localeCompare(String(b.title || ''), 'ja')
  );
  return `
    <div class="rounded-xl bg-slate-900/60 border border-slate-700/70 overflow-hidden">
      <div class="flex items-center justify-between px-3 py-2 border-b border-slate-800">
        <span class="text-xs font-bold text-emerald-300">${escapeHtml(row.note)} の曲</span>
        <span class="text-xs text-slate-500">${row.count}曲</span>
      </div>
      <div class="divide-y divide-slate-800">
        ${entries.map(entry => {
          const keyLabel = formatKeyVal(entry.keyValue);
          return `
            <div role="button" tabindex="0" data-action="open-analysis-song-detail" data-song-id="${escapeHtml(entry.songId)}"
                    class="w-full text-left px-3 py-2.5 hover:bg-slate-800/70 transition-colors cursor-pointer">
              <div class="flex items-center gap-2">
                <div class="min-w-0 flex-1">
                  <p class="min-w-0 text-sm font-bold text-white truncate">${escapeHtml(entry.title || '無題')}</p>
                  ${entry.artist ? `<p class="min-w-0 text-xs text-indigo-400 truncate">${escapeHtml(entry.artist)}</p>` : ''}
                </div>
                <div class="flex-shrink-0 flex flex-col items-end gap-1">
                  <p class="whitespace-nowrap text-xs font-bold text-slate-100">${escapeHtml(entry.lowNote || '—')} 〜 ${escapeHtml(entry.highNote || '—')}</p>
                  <div class="flex items-center gap-1">
                    <span class="whitespace-nowrap px-2 py-1 rounded-md bg-slate-900 border border-slate-700 text-[11px] font-bold text-indigo-300">キー ${escapeHtml(keyLabel)}</span>
                    ${entry.octaveDown ? '<span class="whitespace-nowrap px-2 py-1 rounded-md border text-[11px] font-bold bg-amber-500/20 text-amber-300 border-amber-500/40"><i class="fa-solid fa-arrow-down text-[9px] mr-0.5"></i>オク下</span>' : ''}
                  </div>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function renderVocalAnalysisChart(lowHistogram, highHistogram, selected) {
  const selectedKind = selected.kind === 'high' ? 'high' : 'low';
  const histogram = selectedKind === 'low' ? lowHistogram : highHistogram;
  const rows = [...(histogram.rows || [])];
  const first = rows.findIndex(row => row.count > 0);
  const last = rows.findLastIndex ? rows.findLastIndex(row => row.count > 0) : rows.map(row => row.count > 0).lastIndexOf(true);
  const visibleRows = first >= 0 && last >= first ? rows.slice(first, last + 1) : [];
  const maxCount = Math.max(1, ...visibleRows.map(row => row.count));
  const selectedMidi = selected.midi ?? null;
  const selectedRow = selectedMidi === null ? null : visibleRows.find(row => row.midi === selectedMidi) || null;
  const selectedNote = selectedRow && selectedRow.count > 0 ? `${selectedRow.note} : ${selectedRow.count}曲` : '';
  const zoneLabelMap = { low2: 'low', low1: 'low', mid1: 'mid1', mid2: 'mid2', hi: 'hi', hihi: 'hi' };
  const getZone = note => {
    const match = String(note || '').match(/^(low2|low1|mid1|mid2|hihi|hi)/i);
    return match ? match[1].toLowerCase() : null;
  };
  let previousZoneLabel = null;
  const zoneLabels = visibleRows.map((row, index) => {
    const zone = getZone(row.note);
    if (!zone) return '';
    const display = zoneLabelMap[zone] || zone;
    if (display === previousZoneLabel) return '';
    previousZoneLabel = display;
    const left = visibleRows.length ? (index / visibleRows.length) * 100 : 0;
    return `<span class="absolute top-0 text-[10px] leading-none font-extrabold uppercase tracking-wide text-emerald-300/80 whitespace-nowrap pl-1 border-l border-emerald-400/40" style="left:${left}%">${escapeHtml(display)}</span>`;
  }).join('');
  const barsHtml = visibleRows.map((row, index) => {
    const isA = !!row.note && row.note.endsWith('A');
    const zone = getZone(row.note);
    const previousZone = index > 0 ? getZone(visibleRows[index - 1].note) : null;
    const isZoneStart = !!zone && zone !== previousZone;
    const height = row.count ? Math.max(5, Math.round((row.count / maxCount) * 66)) : 0;
    const isSelected = selectedMidi === row.midi;
    const color = selectedKind === 'low'
      ? (isSelected ? 'bg-emerald-300' : 'bg-emerald-500/85')
      : (isSelected ? 'bg-violet-300' : 'bg-violet-500/85');
    // Strip only a known octave prefix; this keeps the note intact for every zone,
    // including the two-character `hihi` prefix.
    const pitchName = (row.note || '—').replace(/^(?:low2|low1|mid1|mid2|hihi|hi)/i, '');
    const sharp = pitchName.includes('#');
    const showPitchLabel = !sharp;
    const isKeyNote = pitchName === 'C' || pitchName === 'G';
    const labelOffset = sharp ? 'translateY(11px)' : '';
    const pitchClass = showPitchLabel
      ? (isKeyNote ? 'text-[9px] font-bold text-emerald-300' : 'text-[9px] font-semibold text-slate-300')
      : 'text-[8px] text-transparent';
    return `<div class="relative flex-1 min-w-0 overflow-visible ${isA ? 'border-l border-dashed border-slate-500/50' : ''} ${isZoneStart ? 'border-l border-slate-500/60' : ''}"><button type="button" data-action="select-vocal-analysis-bar" data-kind="${selectedKind}" data-midi="${row.midi}" data-note="${escapeHtml(row.note)}" data-count="${row.count}" aria-label="${escapeHtml(row.note)} ${row.count}曲" aria-pressed="${isSelected}" class="relative w-full h-16 flex items-end justify-center rounded-t-sm hover:bg-slate-700/50 ${isSelected ? 'bg-white/10' : ''}">${row.count ? `<span class="absolute text-[9px] leading-none text-slate-200" style="bottom:calc(${height}% + 2px)">${row.count}</span><span class="w-[72%] max-w-5 rounded-t ${color}" style="height:${height}%"></span>` : '<span class="w-1/2 h-px bg-slate-700/50"></span>'}</button><span class="relative z-10 block min-h-[11px] overflow-visible text-center leading-tight whitespace-nowrap ${pitchClass}" style="transform:${labelOffset}">${showPitchLabel ? escapeHtml(pitchName) : ''}</span></div>`;
  }).join('');
  const list = selectedRow && selectedRow.count > 0 ? renderAnalysisSongList(selectedRow) : '';
  const tabButton = (kind, label) => `<button type="button" data-action="select-vocal-analysis-kind" data-kind="${kind}" aria-pressed="${selectedKind === kind}" class="px-2.5 py-1 rounded-md ${selectedKind === kind ? 'bg-slate-600 text-white' : 'text-slate-400 hover:text-white'}">${label}</button>`;
  return `
    <div class="rounded-2xl bg-slate-800/70 border border-slate-700/70 p-3 space-y-2">
      <div class="min-h-6 flex items-center justify-between gap-2 text-xs leading-none">
        <div class="flex items-center gap-1 whitespace-nowrap"><div class="flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-900/70">${tabButton('low', '最低音')}${tabButton('high', '最高音')}</div><span class="text-slate-500 ml-1">${histogram.totalSongs}曲</span></div>
        <span data-vocal-info data-selected-info="${escapeHtml(selectedNote)}" class="min-w-0 text-slate-300 text-right truncate ${selectedNote ? '' : 'hidden'}">${escapeHtml(selectedNote)}</span>
      </div>
      <div class="relative pt-3">
        <div class="relative h-3 flex">${zoneLabels}</div>
        <div class="flex items-end border-b border-slate-700/60">${barsHtml}</div>
      </div>
    </div>
    ${list}
  `;
}

export function renderVocalAnalysisModal(app) {
  const container = document.getElementById('vocal-analysis-content');
  if (!container) return;

  const analysis = analyzeUserVocalRange(app.songs);
  if (analysis.sampleCount === 0) {
    container.innerHTML = `
      <div class="text-center py-10 space-y-2 text-slate-500">
        <i class="fa-solid fa-magnifying-glass-chart text-3xl"></i>
        <p class="text-sm">分析できるデータがありません</p>
        <p class="text-[11px] leading-relaxed">原曲音域が登録された曲に、歌唱状態「歌える」のキー設定を追加すると<br>詳細分析を表示できます。</p>
      </div>
    `;
    return;
  }

  const previousScrollTop = container.scrollTop || 0;
  const lowHistogram = (analysis.histograms && analysis.histograms.low) || { rows: [], totalSongs: 0 };
  const highHistogram = (analysis.histograms && analysis.histograms.high) || { rows: [], totalSongs: 0 };
  const selected = app.vocalAnalysisSelected || { low: null, high: null };

  container.innerHTML = `
    ${renderVocalAnalysisChart(lowHistogram, highHistogram, selected)}
  `;

  container.scrollTop = previousScrollTop;
}

function renderRangeFieldEditor(field, label, value) {
  return `
    <div class="p-3 bg-slate-800/90 rounded-xl border border-slate-700/80 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <label class="text-xs font-bold text-slate-200">${escapeHtml(label)}</label>
        <div class="flex items-center gap-1">
          <button type="button" data-action="shift-analysis-range" data-field="${field}" data-delta="-12"
                  class="range-shift-btn rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 font-bold border border-slate-600 active:scale-95 transition-all whitespace-nowrap">
            -1オクターブ
          </button>
          <button type="button" data-action="shift-analysis-range" data-field="${field}" data-delta="12"
                  class="range-shift-btn rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 font-bold border border-slate-600 active:scale-95 transition-all whitespace-nowrap">
            +1オクターブ
          </button>
        </div>
      </div>
      <select data-change-action="set-analysis-range" data-field="${field}"
              class="w-full px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 text-xs font-bold focus:outline-none focus:border-indigo-500">
        ${buildNoteOptions(value)}
      </select>
    </div>
  `;
}

export function renderSongDetailModal(app) {
  const container = document.getElementById('song-detail-modal-content');
  if (!container) return;

  const song = app.songs.find(item => item.id === app.analysisSongDetailId);
  if (!song) {
    container.innerHTML = '<p class="text-xs text-slate-500 text-center py-6">楽曲が見つかりません</p>';
    return;
  }

  const draft = app.analysisRangeDraft || { low: null, high: null, falsetto: null };
  const estimatedChecked = app.analysisEstimatedDraft === true;
  const baselineChecked = app.analysisBaselineDraft === true;
  const draftKeys = Array.isArray(app.analysisKeyDraft) ? app.analysisKeyDraft : (song.keys || []);
  const keyRows = draftKeys.map((k, index) => {
    const actual = calcShiftedRange(draft, k.value, Boolean(k.octaveDown));
    const actualHigh = actual ? maxNote(actual.high, actual.falsetto) : null;
    const actualLabel = actual && actual.low && actualHigh
      ? `${formatNoteValue(actual.low)} 〜 ${formatNoteValue(actualHigh)}`
      : '音域が未設定です';
    const st = getStatusDefinition(k.status);
    const octaveActive = Boolean(k.octaveDown)
      ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
      : 'bg-slate-900 text-slate-400 border-slate-700';
    return `<div class="p-2 rounded-lg bg-slate-900/40 border border-slate-700/60 space-y-1.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-bold text-slate-300">キー ${formatKeyVal(k.value)} <span class="text-[10px] text-slate-500">${st.symbol}</span></span>
        <div class="flex items-center gap-1">
          <button type="button" data-action="shift-analysis-draft-key" data-key-index="${index}" data-delta="-1"
                  class="compact-btn rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 font-bold border border-slate-600 active:scale-95 transition-all">−</button>
          <button type="button" data-action="shift-analysis-draft-key" data-key-index="${index}" data-delta="1"
                  class="compact-btn rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 font-bold border border-slate-600 active:scale-95 transition-all">＋</button>
          <button type="button" data-action="toggle-analysis-draft-octave" data-key-index="${index}"
                  class="compact-btn rounded-lg border font-bold transition-colors ${octaveActive}"><i class="fa-solid fa-arrow-down text-[8px] mr-0.5"></i>オク下</button>
        </div>
      </div>
      <p class="text-[11px] text-slate-300 font-medium text-right">${actualLabel}</p>
    </div>`;
  }).join('');

  container.innerHTML = `
        <div class="space-y-1 border-b border-slate-800 pb-3">
      <h4 class="text-base font-bold text-white leading-snug">${escapeHtml(song.title)}</h4>
      ${song.artist ? `<p class="text-xs text-indigo-400 font-medium">${escapeHtml(song.artist)}</p>` : ''}
    </div>

    <div class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <h4 class="text-xs font-bold text-slate-300">原曲音域の編集</h4>
        <span class="text-xs text-slate-500">保存でマイ音域を即再計算</span>
      </div>
      ${renderRangeFieldEditor('low', '最低音', draft.low)}
      ${renderRangeFieldEditor('high', '最高音', draft.high)}
      <label class="flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-800/70 border border-slate-700/80 text-xs font-medium text-slate-200 cursor-pointer">
        <input type="checkbox" data-change-action="set-analysis-estimated" ${estimatedChecked ? 'checked' : ''} class="accent-amber-500">
        <span>推定値として扱う（PC解析など）</span>
      </label>
    </div>

    <div class="p-3 bg-slate-800/70 rounded-xl border border-slate-700/80 space-y-1.5">
      <p class="text-xs font-bold text-slate-400">キー＆オク下設定（編集中）</p>
      ${keyRows || '<p class="text-xs text-slate-500">キー設定がありません</p>'}
    </div>

    <label class="flex items-center gap-3 px-4 py-3 min-h-14 rounded-xl bg-emerald-950/40 border border-emerald-700/50 text-sm font-medium text-emerald-100 cursor-pointer">
      <input type="checkbox" data-change-action="set-analysis-baseline" ${baselineChecked ? 'checked' : ''} class="h-5 w-5 shrink-0 accent-emerald-500">
      <span>マイ音域の基準に含める</span>
    </label>

    ${renderAnalysisRequestPanel(
      app,
      song,
      draft.low || draft.high ? 'PCで再解析' : 'PCで解析'
    )}

    <div class="flex gap-2 pt-1">
      <button type="button" data-action="save-analysis-song-range"
              class="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold shadow-lg active:scale-[0.98] transition-all">
        <i class="fa-solid fa-floppy-disk mr-1"></i>保存する
      </button>
      <button type="button" data-action="close-song-detail-modal"
              class="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-bold border border-slate-700 active:scale-[0.98] transition-all">
        閉じる
      </button>
    </div>
  `;
}

function buildNoteOptions(selected, includeEmpty = true) {
  let options = includeEmpty ? '<option value="">未設定</option>' : '';
  for (let midi = 21; midi <= 92; midi += 1) {
    const note = midiToNote(midi);
    if (!note) continue;
    const isSelected = selected && String(selected).toLowerCase() === note.toLowerCase();
    options += `<option value="${note}"${isSelected ? ' selected' : ''}>${note}</option>`;
  }
  return options;
}

export function renderFormRange(app) {
  const range = app.formRange || { low: null, high: null, falsetto: null, estimated: false };
  const lowEl = document.getElementById('form-range-low');
  const highEl = document.getElementById('form-range-high');
  if (lowEl) lowEl.innerHTML = buildNoteOptions(range.low);
  if (highEl) highEl.innerHTML = buildNoteOptions(range.high);
  const estimatedEl = document.getElementById('form-range-estimated');
  if (estimatedEl) estimatedEl.checked = range.estimated === true;
}

function maxNote(first, second) {
  const a = noteToMidi(first);
  const b = noteToMidi(second);
  if (a === null) return b === null ? null : second;
  if (b === null) return first;
  return a >= b ? first : second;
}

export function setupEventListeners(app) {
  // 歌唱状態フィルターボタンの表示を設定定義から同期
  STATUS_KEYS.forEach(status => {
    const btn = document.getElementById(`btn-status-${status}`);
    if (btn) {
      const def = getStatusDefinition(status);
      btn.textContent = `${def.symbol} ${def.label}`;
    }
  });

  document.addEventListener('toggle', (e) => {
    const target = e.target;
    if (!target || typeof target.matches !== 'function') return;
    if (!target.matches('details[data-analysis-queue]')) return;
    app.analysisQueueExpanded = target.open;
  }, true);

  document.addEventListener('click', (e) => {
    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;

    switch (actionEl.dataset.action) {
      case 'toggle-detail-baseline':
        e.stopPropagation();
        app.setSongBaseline(app.selectedSongId, actionEl.checked);
        break;
      case 'navigate-list':
        app.goToList();
        break;
      case 'open-gacha':
        app.openGacha();
        break;
      case 'open-vocal-range':
        app.openVocalRangeModal();
        break;
      case 'set-vocal-range-filter':
        app.vocalRangeFilter = actionEl.dataset.filter || 'all';
        renderVocalRangeModal(app);
        break;
      case 'open-edit-selected':
        app.openEditForm(app.selectedSongId);
        break;
      case 'open-bulk-import':
        app.openBulkImportModal();
        break;
      case 'retry-load-songs':
        app.retryLoadSongs();
        break;
      case 'close-bulk-import':
        app.closeBulkImportModal();
        break;
      case 'submit-bulk-import':
        app.importVocalRanges();
        break;
      case 'close-vocal-range':
        app.closeVocalRangeModal();
        break;
      case 'open-vocal-analysis':
        app.openVocalAnalysisModal();
        break;
      case 'close-vocal-analysis':
        app.closeVocalAnalysisModal();
        break;
      case 'select-vocal-analysis-bar':
        app.selectVocalAnalysisBar(actionEl.dataset.kind, Number(actionEl.dataset.midi));
        renderVocalRangeModal(app);
        break;
      case 'clear-vocal-filter':
        app.vocalAnalysisSelected = { ...(app.vocalAnalysisSelected || {}), midi: null };
        renderVocalRangeModal(app);
        break;
      case 'select-vocal-analysis-kind':
        app.selectVocalAnalysisKind(actionEl.dataset.kind);
        renderVocalRangeModal(app);
        break;
      case 'open-analysis-song-detail':
        app.openAnalysisSongDetail(actionEl.dataset.songId);
        break;
      case 'close-song-detail-modal':
        app.closeSongDetailModal();
        break;
      case 'shift-analysis-range':
        app.shiftAnalysisRange(actionEl.dataset.field, Number(actionEl.dataset.delta));
        break;
      case 'shift-analysis-draft-key':
        app.shiftAnalysisDraftKey(Number(actionEl.dataset.keyIndex), Number(actionEl.dataset.delta));
        break;
      case 'toggle-analysis-draft-octave':
        app.toggleAnalysisDraftKeyOctave(Number(actionEl.dataset.keyIndex));
        break;
      case 'save-analysis-song-range':
        app.saveAnalysisSongRange();
        break;
      case 'request-analysis': {
        const songId = actionEl.dataset.songId || app.selectedSongId;
        if (typeof app.isAnalysisRequestSubmitting === 'function' && app.isAnalysisRequestSubmitting(songId)) break;
        const label = actionEl.textContent.trim() || 'PCで解析';
        if (!window.confirm(`${label}をリクエストしますか？`)) break;
        app.requestAnalysisForSong(songId);
        break;
      }
      case 'cancel-analysis-request': {
        const requestId = actionEl.dataset.requestId;
        if (!requestId || actionEl.disabled) break;
        app.cancelAnalysisRequest(requestId);
        break;
      }
      case 'set-suggestion-ceiling': {
        e.stopPropagation();
        app.suggestionTargetHigh = actionEl.dataset.note;
        const targetSong = (app.songs || []).find(s => s.id === actionEl.dataset.songId);
        const box = document.getElementById('detail-key-suggestion');
        if (targetSong && box) {
          box.outerHTML = renderKeySuggestionCard(targetSong, app);
        }
        break;
      }
      case 'set-suggestion-variant': {
        e.stopPropagation();
        app.suggestionVariantBySong ||= {};
        app.suggestionVariantBySong[actionEl.dataset.songId] = actionEl.dataset.variant;
        const targetSong = (app.songs || []).find(s => s.id === actionEl.dataset.songId);
        const box = document.getElementById('detail-key-suggestion');
        if (targetSong && box) box.outerHTML = renderKeySuggestionCard(targetSong, app);
        break;
      }
      case 'open-add-form':
        app.openAddForm();
        break;
      case 'clear-search':
        app.clearSearch();
        break;
      case 'toggle-index-accordion':
        app.toggleIndexAccordion();
        break;
      case 'toggle-status-filter':
        app.toggleStatusFilter(actionEl.dataset.status);
        break;
      case 'toggle-want-filter':
        app.toggleWantToSingFilter();
        break;
      case 'toggle-findkey-filter':
        app.toggleFindKeyFilter();
        break;
      case 'set-index-type':
        app.setIndexType(actionEl.dataset.indexType);
        break;
      case 'toggle-gyou-filter':
        app.toggleGyouFilter(actionEl.dataset.gyou);
        break;
      case 'reset-filters':
        app.resetAllFilters();
        break;
      case 'open-detail':
        app.navigate('detail', actionEl.dataset.songId);
        break;
      case 'filter-artist':
        app.filterByArtist(actionEl.dataset.artist);
        break;
      case 'clear-artist-filter':
        app.clearArtistFilter();
        break;
      case 'open-edit-form':
        app.openEditForm();
        break;
      case 'confirm-delete':
        app.confirmDeleteSong();
        break;
      case 'toggle-detail-want':
        app.toggleDetailWantToSing();
        break;
      case 'cancel-form':
        app.cancelForm();
        break;
      case 'toggle-reading-accordion':
        app.toggleReadingAccordion();
        break;
      case 'toggle-range-accordion':
        app.toggleRangeAccordion();
        break;
      case 'add-key':
        app.addKeyToForm();
        break;
      case 'form-key-decrement':
        app.updateFormKeyValue(Number(actionEl.dataset.index), -1);
        break;
      case 'form-key-increment':
        app.updateFormKeyValue(Number(actionEl.dataset.index), 1);
        break;
      case 'form-key-status':
        app.setFormKeyStatus(Number(actionEl.dataset.index), actionEl.dataset.status);
        break;
      case 'form-key-octave':
        app.toggleFormKeyOctave(Number(actionEl.dataset.index));
        break;
      case 'remove-form-key':
        if (window.confirm('このキー設定を削除しますか？')) app.removeKeyFromForm(Number(actionEl.dataset.index));
        break;
      case 'add-video-url':
        app.addVideoUrlFromInput();
        break;
      case 'remove-form-youtube':
        app.removeFormYouTube(Number(actionEl.dataset.index));
        break;
      case 'toggle-form-findkey':
        app.toggleFormFindKey();
        break;
      case 'spin-gacha':
        app.spinGacha();
        break;
      case 'view-gacha-detail':
        app.viewGachaSongDetail();
        break;
      case 'close-gacha':
        app.closeGacha();
        break;
      case 'close-delete-modal':
        app.closeDeleteModal();
        break;
      case 'execute-delete':
        app.executeDeleteSong();
        break;
      default:
        break;
    }
  });

  document.addEventListener('change', (e) => {
    const target = e.target;
    if (target.id === 'sort-select') {
      app.handleSortChange(target.value);
      return;
    }
    if (target.dataset.changeAction === 'sort-vocal-entries') {
      app.vocalEntrySort = target.value;
      renderVocalRangeModal(app);
      return;
    }
    if (target.dataset.changeAction === 'set-vocal-range-list-sort') {
      app.vocalRangeListSort = target.value;
      renderVocalRangeModal(app);
      return;
    }
    if (target.dataset.changeAction === 'set-form-key-value') {
      app.setFormKeyValueDirect(Number(target.dataset.index), target.value);
      return;
    }
    if (target.dataset.changeAction === 'set-analysis-range') {
      app.setAnalysisRangeField(target.dataset.field, target.value);
      return;
    }
    if (target.dataset.changeAction === 'set-analysis-baseline') {
      app.analysisBaselineDraft = target.checked;
      return;
    }
    if (target.dataset.changeAction === 'set-analysis-estimated') {
      app.analysisEstimatedDraft = target.checked;
      return;
    }
    if (target.dataset.changeAction === 'set-my-range') {
      app.setMyRangeField(target.dataset.field, target.value);
      return;
    }
    if (target.id === 'form-range-estimated') {
      if (app.formRange) app.formRange.estimated = target.checked;
    }
  });

  document.addEventListener('input', (e) => {
    const target = e.target;
    if (target.dataset.changeAction === 'set-form-key-value' && target.value !== '') {
      const value = Number(target.value);
      if (Number.isFinite(value)) app.formKeys[Number(target.dataset.index)].value = Math.min(7, Math.max(-7, Math.trunc(value)));
    }
  });

  document.addEventListener('pointerover', (e) => {
    const bar = e.target.closest('[data-action="select-vocal-analysis-bar"]');
    if (!bar) return;
    const info = bar.closest('#vocal-range-content, #vocal-analysis-content')?.querySelector('[data-vocal-info]');
    if (!info) return;
    info.textContent = `${bar.dataset.note} : ${bar.dataset.count}曲`;
    info.classList.remove('hidden');
  });

  document.addEventListener('pointerout', (e) => {
    const bar = e.target.closest('[data-action="select-vocal-analysis-bar"]');
    if (!bar || (e.relatedTarget && bar.contains(e.relatedTarget))) return;
    const info = bar.closest('#vocal-range-content, #vocal-analysis-content')?.querySelector('[data-vocal-info]');
    if (!info) return;
    info.textContent = info.dataset.selectedInfo || '';
    info.classList.toggle('hidden', !info.dataset.selectedInfo);
  });

  document.addEventListener('input', (e) => {
    const target = e.target;
    if (target.id === 'search-input') {
      app.handleSearch(target.value);
      return;
    }
    if (target.dataset.inputAction === 'set-form-key-memo') {
      app.setFormKeyMemo(Number(target.dataset.index), target.value);
    }
  });

  const songForm = document.getElementById('song-form');
  if (songForm) {
    songForm.addEventListener('submit', (e) => app.saveSong(e));
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const modal = history.state ? history.state.modal : null;
      if (modal === 'analysisSongDetail') {
        app.closeSongDetailModal();
        return;
      }
      if (modal === 'vocalAnalysis') {
        app.closeVocalAnalysisModal();
        return;
      }
      app.closeGacha();
      app.closeDeleteModal();
      app.closeVocalRangeModal();
      app.closeBulkImportModal();
      return;
    }
    if (e.target && e.target.id === 'form-yt-input' && e.key === 'Enter') {
      e.preventDefault();
      app.addVideoUrlFromInput();
    }
  });

  window.addEventListener('online', () => {
    app.syncWithCloud();
  });

  window.addEventListener('popstate', (e) => {
    const modal = e.state ? e.state.modal : null;

    if (modal !== 'vocalAnalysis' && modal !== 'analysisSongDetail') {
      app.closeSongDetailModal(true);
      app.closeVocalAnalysisModal(true);
    }

    if (e.state) {
      if (modal === 'gacha') {
        app.closeDeleteModal(true);
        app.closeVocalRangeModal(true);
        document.getElementById('gacha-modal').classList.remove('hidden');
      } else if (modal === 'delete') {
        const songId = e.state.param;
        if (!songId || !app.songs.some(song => song.id === songId)) {
          app.closeGacha(true);
          app.closeVocalRangeModal(true);
          app.goToList();
          return;
        }
        app.songToDeleteId = songId;
        app.closeGacha(true);
        app.closeVocalRangeModal(true);
        document.getElementById('delete-modal').classList.remove('hidden');
      } else if (modal === 'vocalAnalysis') {
        app.closeGacha(true);
        app.closeDeleteModal(true);
        app.closeSongDetailModal(true);
        const rangeModalEl = document.getElementById('vocal-range-modal');
        const analysisModalEl = document.getElementById('vocal-analysis-modal');
        if (rangeModalEl) rangeModalEl.classList.remove('hidden');
        if (analysisModalEl) analysisModalEl.classList.remove('hidden');
        renderVocalRangeModal(app);
        renderVocalAnalysisModal(app);
      } else if (modal === 'analysisSongDetail') {
        app.closeGacha(true);
        app.closeDeleteModal(true);
        const rangeModalEl = document.getElementById('vocal-range-modal');
        if (rangeModalEl) rangeModalEl.classList.remove('hidden');
        renderVocalRangeModal(app);
        if (e.state.parentModal === 'vocalAnalysis') {
          const analysisModalEl = document.getElementById('vocal-analysis-modal');
          if (analysisModalEl) analysisModalEl.classList.remove('hidden');
          renderVocalAnalysisModal(app);
        }
        const songId = e.state.songId;
        const song = songId ? app.songs.find(item => item.id === songId) : null;
        if (song) {
          if (typeof app.setupAnalysisSongDraft === 'function') {
            app.setupAnalysisSongDraft(song);
          } else {
            app.analysisSongDetailId = songId;
            app.analysisRangeDraft = {
              low: song.range && song.range.low ? song.range.low : null,
              high: (() => {
                const high = noteToMidi(song.range && song.range.high);
                const falsetto = noteToMidi(song.range && song.range.falsetto);
                if (high === null) return falsetto === null ? null : midiToNote(falsetto);
                return midiToNote(falsetto === null ? high : Math.max(high, falsetto));
              })()
            };
            app.analysisEstimatedDraft = song.range && song.range.estimated === true;
            app.analysisKeyDraft = Array.isArray(song.keys)
              ? song.keys.map(k => ({ ...k, octaveDown: Boolean(k.octaveDown) }))
              : [];
          }
          const detailModalEl = document.getElementById('song-detail-modal');
          if (detailModalEl) detailModalEl.classList.remove('hidden');
          renderSongDetailModal(app);
        } else {
          app.closeSongDetailModal(true);
        }
      } else if (modal === 'vocalRange') {
        app.closeGacha(true);
        app.closeDeleteModal(true);
        document.getElementById('vocal-range-modal').classList.remove('hidden');
        renderVocalRangeModal(app);
      } else {
        app.closeGacha(true);
        app.closeDeleteModal(true);
        app.closeVocalRangeModal(true);

        if (e.state.view === 'detail') {
          const songId = e.state.param;
          if (!songId || !app.songs.some(song => song.id === songId)) {
            history.replaceState({ view: 'list', param: null }, '');
            app.navigate('list', null, false);
            return;
          }
        }

        if (e.state.view) {
          app.navigate(e.state.view, e.state.param, false);
        }
      }
    }
  });
}
