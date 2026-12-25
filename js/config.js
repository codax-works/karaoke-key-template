export const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_PROJECT_ID.firebasestorage.app",
  messagingSenderId: "YOUR_MESSAGING_SENDER_ID",
  appId: "YOUR_APP_ID"
};

export const KARAOKE_STATUS = {
  verified: {
    symbol: "⭕️",
    label: "歌える",
    textClass: "text-emerald-400",
    bgClass: "bg-emerald-500",
    filterActiveClass: "bg-emerald-700 border-emerald-600 text-white shadow",
    formActiveClass: "bg-emerald-700 text-white"
  },
  uncertain: {
    symbol: "△",
    label: "微妙",
    textClass: "text-amber-400",
    bgClass: "bg-amber-500",
    filterActiveClass: "bg-amber-700 border-amber-600 text-white shadow",
    formActiveClass: "bg-amber-700 text-white"
  },
  guess: {
    symbol: "?",
    label: "分からん",
    textClass: "text-violet-400",
    bgClass: "bg-violet-600",
    filterActiveClass: "bg-violet-700 border-violet-600 text-white shadow",
    formActiveClass: "bg-violet-700 text-white"
  }
};

export const STATUS_KEYS = Object.keys(KARAOKE_STATUS);

export const GYOU_FILTERS = ["あ", "か", "さ", "た", "な", "は", "ま", "や", "ら", "わ", "他"];

export function getStatusDefinition(status) {
  return KARAOKE_STATUS[status] || KARAOKE_STATUS.guess;
}
