export class AppState {
  constructor() {
    this.songs = [];
    this.currentView = 'list';
    this.selectedSongId = null;
    this.searchQuery = '';
    this.filterArtist = null;
    this.songMetaCache = new Map();

    // 絞り込み条件（一覧復元対応）
    this.filterStatus = new Set(); // 'verified', 'uncertain', 'guess'
    this.filterGyou = new Set();   // 'あ', 'か', 'さ'... '他'
    this.filterWantToSing = false;
    this.filterFindKey = false;

    this.indexType = 'title'; // 'title' or 'artist'
    this.sortBy = 'title'; // 'title' or 'artist'
    this.gachaSelectedSongId = null;
    this.songToDeleteId = null;
    this.formKeys = [];
    this.formYouTube = [];
    this.formFindKey = false;
    this.formRange = { low: null, high: null, falsetto: null, estimated: false };

    this.vocalAnalysisSelected = { low: null, high: null };
    this.vocalRangeFilter = 'all';
    this.vocalAnalysisScroll = { low: 0, high: 0 };
    this.analysisSongDetailId = null;
    this.analysisRangeDraft = { low: null, high: null, falsetto: null };
    this.analysisEstimatedDraft = false;
    this.analysisKeyDraft = [];
    this.analysisRequests = [];
    this.analysisRequestError = null;
    this.analysisRequestErrorSongId = null;
    this.analysisRequestSubmittingIds = new Set();
    this.analysisRequestCancellingIds = new Set();
    this.analysisRequestInFlight = new Map();
    this.analysisRequestsVersion = 0;
    this.analysisQueueExpanded = false;
    this.myRange = { low: 'mid1C', high: 'hiC' };
    this.dismissedAnalysisRequestIds = new Set();
    this.toastTimer = null;
  }
}
