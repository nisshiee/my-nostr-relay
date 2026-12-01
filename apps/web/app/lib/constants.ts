/** ブートストラップリレー群（kind:10002/kind:3取得用） */
export const BOOTSTRAP_RELAYS = [
  "wss://relay.nostr.nisshiee.org",  // 自分のリレー（最優先）
  "wss://yabu.me",                    // 日本アグリゲーター
  "wss://nos.lol",                    // 海外大手
  "wss://relay.damus.io",             // Damus公式リレー
];

/** ブートストラップ用EOSEタイムアウト（ms）。リレーからEOSEが返らない場合にこの時間で打ち切る */
export const BOOTSTRAP_EOSE_TIMEOUT = 3000;

/** WebSocket接続確立のタイムアウト（ms）。この時間内に接続できないリレーは諦める */
export const MAX_WAIT_FOR_CONNECTION = 1000;

/** Masonryグリッドの1列幅目安（px） */
export const COLUMN_WIDTH = 320;

/** 新しさスコアの半減期（秒）。30分で半減 */
export const SCORE_HALF_LIFE = 1800;

/** オーナー（ログインユーザー）の投稿に適用する半減期（秒）。1時間で半減 */
export const OWNER_SCORE_HALF_LIFE = 3600;

/** スコア再計算の間隔（ms） */
export const SCORE_UPDATE_INTERVAL = 10000;

/** 種類を問わず、キャンバスに表示するカードの上限 */
export const MAX_VISIBLE_CARDS = 100;

/** リレーの取得と購読中のメモリを抑えるための、素材イベントの上限。表示枠とは独立。 */
export const MAX_FEED_SOURCE_EVENTS = 500;

/** 未測定カードのデフォルト高さ推定値（px） */
export const DEFAULT_CARD_HEIGHT = 120;

/** カード間の縦方向ギャップ（px）— mb-3 相当 */
export const GAP = 12;

/** カラム間の横方向ギャップ（px）— gap-4 相当 */
export const COLUMN_GAP = 16;

/** ドミノアニメーションの1ステップあたりの遅延（秒） */
export const DOMINO_DELAY = 0.1;

/** リアクション再subscribe間隔（ms） */
export const REACTION_POLL_INTERVAL = 30_000;

/** リアクションsubscribeのsince安全マージン（秒） */
export const REACTION_SINCE_SAFETY_MARGIN = 10;

/** スレッド再帰フェッチの最大深度 */
export const MAX_THREAD_DEPTH = 10;

/** Blossomアップロード先URL (BUD-02) */
export const BLOSSOM_UPLOAD_URL = "https://share.yabu.me/upload";

/** Blossom認証イベントの有効期限（秒） */
export const BLOSSOM_AUTH_EXPIRATION = 60;

/** 引力（gravity）の重み係数。押し出し先選択時のスコア調整に使用 */
export const GRAVITY_WEIGHT = 10;

/** 引力計算の距離カットオフ（px）。これ以上離れたカードペアはpull=0として扱う */
export const GRAVITY_CUTOFF = 2200;

/** NIP-89 client tag — アプリ識別用 */
export const CLIENT_TAG = [
  "client",
  "Nostr Live Canvas",
  "31990:73491509b8e2d80840873b5a13ba98a5d1ac3a16c9292e106b1f2eda31152c52:nostr-live-canvas",
  "wss://relay.nostr.nisshiee.org",
];
