// ==UserScript==
// @name         ちいかわマーケット 内部API最速検知＆自動カート投入
// @namespace    https://chiikawamarket.jp/
// @version      1.6.0
// @description  開閉式・ドラッグ移動式パネル（キーワード検索欄2つ〜・各欄数量1〜10）。Shopify内部APIだけで最速検知し、バックグラウンドでカート投入して決済画面へ移行します。決済画面の支払いは手動です（自動支払いはしません）。
// @author       Muse
// @updateURL    https://raw.githubusercontent.com/omotimotimotidayo/chiikawa-market-fast-buy/main/chiikawa-market-fast-buy.meta.js
// @downloadURL  https://raw.githubusercontent.com/omotimotimotidayo/chiikawa-market-fast-buy/main/chiikawa-market-fast-buy.user.js
// @match        https://chiikawamarket.jp/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-start
// @noframes
// ==/UserScript==

/* ============================================================
 * 署名 / Signature
 *   Script : ちいかわマーケット 内部API最速検知＆自動カート投入
 *   Author : Muse（山村さん専用に作成）
 *   Version: 1.6.0
 *   更新   : @updateURL / @downloadURL を設定すると
 *            Tampermonkeyが自動でアップデート確認します。
 *            設定は release.py で行います（README-UPDATE.md参照）。
 * ============================================================ */

(function () {
  'use strict';

  /* ============================================================
   * ちいかわマーケット（Shopify Plus）用・内部API最速検知
   *
   * 検知は画面表示ではなく内部APIのJSON応答だけがトリガーです。
   * どれか最速の1経路が当たれば即カート投入し、他はロックで無効化。
   *
   *  経路A: Web Worker ポーリング（既定ON）
   *    Worker内のタイマーはタブ表示状態で間引かれにくい。
   *    - GET /collections/<対象>/products.json?limit=250
   *        （コレクションから検知。対象はパネルで指定、空欄なら
   *          開いているコレクション、無ければ全商品 all）
   *    - GET /search/suggest.json?q=<キーワード>
   *        （unavailable_products=show で売り切れ・販売開始前も拾い、
   *          商品ハンドルを「候補」として学習します）
   *  経路B: サイト自身の内部API通信の傍受（既定ON）
   *    ページ本体の fetch / XHR を差し替え、サイトが受け取った
   *    JSONを描画前に解析して検知します。
   *  経路C: メインスレッド・ポーリング（フォールバック＋安全網）
   *    - GET /collections/<対象>/products.json?limit=250（コレクション検知）
   *    - GET /products.json?limit=250（新着側の安全網）
   *    - GET /search/suggest.json（キーワードごと）
   *  高速経路: 学習済み候補だけを単品JSONで叩く
   *    - GET /products/<handle>.js
   *    通常監視では毎ループ、バースト中は100ms間隔・最大3並列。
   *    全商品リストを回すより圧倒的に軽く、発売・再販の瞬間を拾えます。
   *
   * 検知条件: キーワード一致 かつ variants[].available === true
   * 投入: POST /cart/add.js → 成功即 location.assign('/checkout')
   * 決済画面の支払いは手動です。このスクリプトは支払いボタンを押しません。
   * Shopify側のチェックアウト待機列（キュー）は短縮できません。
   * 429 / 503 時は自動バックオフ（Retry-After尊重・最大30秒）。
   * ============================================================ */

  const VERSION = '1.6.0'; // パネル上部に表示。release.pyが@versionと同期
  const ORIGIN = location.origin;
  const ALL_PRODUCTS_URL = ORIGIN + '/products.json?limit=250&sort_by=created-descending';
  const CART_ADD_URL = '/cart/add.js';
  const CHECKOUT_URL = '/checkout';
  const MAX_QTY = 10;

  const clampQty = (n) => Math.min(MAX_QTY, Math.max(1, parseInt(n, 10) || 1));

  // ---------- 設定保存 ----------
  const store = {
    get(k, d) { try { const v = GM_getValue(k); return v === undefined ? d : v; }
      catch (_) { try { const v = localStorage.getItem('ck_' + k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } } },
    set(k, v) { try { GM_setValue(k, v); } catch (_) {}
      try { localStorage.setItem('ck_' + k, JSON.stringify(v)); } catch (_) {} }
  };

  const state = {
    running: false, buying: false, worker: null, workerAlive: false,
    checks: 0, fastChecks: 0, backoffMs: 0, timer: null, seen: new Set(),
    // キーワード欄はデフォルト2欄（＋ボタンで最大10欄まで追加可）
    kwItems: (() => {
      const saved = store.get('kwItems', null);
      if (Array.isArray(saved) && saved.length) {
        return saved.slice(0, 10).map(x => ({ kw: String((x && x.kw) || ''), qty: clampQty(x && x.qty) }));
      }
      return [{ kw: '', qty: 1 }, { kw: '', qty: 1 }];
    })(),
    interval: Math.max(300, parseInt(store.get('interval', 500), 10) || 500),
    // 2欄は「別々の商品」を狙う使い方が多いため既定は「いずれかを含む」
    matchMode: store.get('matchMode', 'any'),
    fallbackQty: store.get('fallbackQty', true),
    clearCartFirst: store.get('clearCartFirst', true),
    useWorker: store.get('useWorker', true),
    useIntercept: store.get('useIntercept', true),
    useAll: store.get('useAll', true),
    useCollection: store.get('useCollection', true),
    collection: store.get('collection', ''),
    autoStart: store.get('autoStart', false),
    burstUntil: 0, burstTimer: null, pollInFlight: false, fastInFlight: 0,
    lastSuggestFastAt: 0, lastHeavyBurstAt: 0, lastFastStatusAt: 0,
    suggestPrefix: undefined, deepScanSig: '', deepScanning: false, scanPage: 2,
    scheduleTime: store.get('scheduleTime', '11:00'), armedTarget: 0, buyNotBefore: 0, armTimer: null,
    excludeKw: store.get('excludeKw', ''), maxPrice: parseInt(store.get('maxPrice', 0), 10) || 0,
    boughtKws: new Set(), batchTimer: null, batchCleared: false,
  };

  const kwItems = () => (state.kwItems || [])
    .map(x => ({ kw: String(x.kw || '').trim().toLowerCase(), qty: clampQty(x.qty) }))
    .filter(x => x.kw);
  const keywords = () => kwItems().map(x => x.kw);

  // 対象コレクション: パネル指定（URL貼り付け可）> 開いているコレクションページ > 全商品(all)
  function collectionHandle() {
    const raw = String(state.collection || '').trim();
    const fromUrl = raw.match(/\/collections\/([^/?#]+)/);
    if (fromUrl) return decodeURIComponent(fromUrl[1]);
    if (/^[a-z0-9][a-z0-9-_]*$/i.test(raw)) return raw;
    const page = location.pathname.match(/^\/collections\/([^/?#]+)/);
    if (page && page[1] !== 'all') return decodeURIComponent(page[1]);
    return 'all';
  }
  const collectionUrl = () =>
    ORIGIN + '/collections/' + encodeURIComponent(collectionHandle()) + '/products.json?limit=250&sort_by=created-descending';
  // 検索APIへの問い合わせ: 欄全体＋各語（長い語ほど特定しやすいので優先）。最大4件
  const suggestKeywords = () => {
    const qs = [];
    for (const k of keywords()) {
      qs.push(k);
      for (const tok of k.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length)) qs.push(tok);
    }
    return [...new Set(qs.filter(Boolean))].slice(0, 4);
  };

  // キーワード一致判定。戻り値 {qty, kw} / 不一致は null。
  // バリアント名（例: トレーディング系のキャラ名）も検索対象に含める。
  // 表記ゆれ吸収: 全角半角・カタカナ→ひらがな・空白と記号を除去して比較する
  // （例: キーワード「ヘアバンドモモンガ」が「ふわふわヘアバンド（モモンガ）」に一致）
  const norm = (t) => String(t || '').normalize('NFKC').toLowerCase()
    .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[\s\u3000・,、。．.\-ー―_/\\|()（）\[\]【】「」『』:：;；!！?？~〜+＋&＆'’"”]/g, '');
  const hayCache = new Map();
  function hayOf(p) {
    const key = p.id || p.handle || p.title;
    const hit = hayCache.get(key);
    if (hit && hit.title === p.title) return hit.hay;
    const variantTitles = (p.variants || []).map(v => v.title || '').join(' ');
    const hay = norm([p.title || '', p.handle || '',
      (Array.isArray(p.tags) ? p.tags.join(' ') : (p.tags || '')),
      p.vendor || '', p.product_type || '', variantTitles].join(' '));
    if (hayCache.size > 600) hayCache.clear();
    hayCache.set(key, { title: p.title, hay });
    return hay;
  }
  function matchInfo(p) {
    const items = kwItems();
    if (!items.length || !p) return null; // キーワード未入力では何も買わない（誤購入防止）
    const hay = hayOf(p);
    // 除外キーワードを含む商品は買わない（セット品・別キャラ等の誤購入防止）
    const exToks = String(state.excludeKw || '').split(/\s+/).filter(Boolean).map(norm).filter(Boolean);
    if (exToks.some(t => hay.includes(t))) return null;
    // 欄内はスペース区切りで複数語OK（全語を含む商品に一致）。スペース無しで繋げた形も試す
    const fieldHit = (kw) => {
      const toks = kw.split(/\s+/).filter(Boolean).map(norm).filter(Boolean);
      if (!toks.length) return false;
      return toks.every(tok => hay.includes(tok)) || hay.includes(toks.join(''));
    };
    if (state.matchMode === 'any') {
      // 複数欄まとめて投入: まだ買えていない欄の一致を優先する
      const hit = items.find(x => !state.boughtKws.has(x.kw) && fieldHit(x.kw)) || items.find(x => fieldHit(x.kw));
      return hit ? { qty: hit.qty, kw: hit.kw } : null;
    }
    return items.every(x => fieldHit(x.kw)) ? { qty: items[0].qty, kw: items[0].kw } : null;
  }

  // 在庫ありバリアントの選択。キーワードがバリアント名に含まれるものを優先
  // （例: キーワード「モモンガ」で全8種トレーディングのモモンガ枠を取る）。
  // products.jsonの価格は文字列（円）、単品.jsの価格は数値（銭単位）で来る
  const priceYen = (v) => {
    if (!v || v.price == null) return null;
    return typeof v.price === 'string' ? parseFloat(v.price) : v.price / 100;
  };
  function chooseVariant(p, kw) {
    let avail = (p.variants || []).filter(v => v.available === true && v.id);
    if (state.maxPrice > 0) avail = avail.filter(v => { const y = priceYen(v); return y == null || y <= state.maxPrice; });
    if (!avail.length) return null;
    if (kw) {
      const toks = kw.split(/\s+/).filter(Boolean);
      const byTitle = avail.find(v => toks.some(tok => norm(v.title).includes(norm(tok))));
      if (byTitle) return byTitle;
    }
    return avail[0];
  }

  // ---------- UI（開閉式パネル） ----------
  let el = {};
  function buildUI() {
    if (document.getElementById('ck-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'ck-panel';
    panel.innerHTML = `
<style>
#ck-panel{position:fixed;right:10px;bottom:10px;z-index:999999;width:min(580px,calc(100vw - 16px));
max-height:calc(100dvh - 20px);overflow-y:auto;overscroll-behavior:contain;background:#fff5f7;color:#4a2c35;
border:2px solid #f7b8c4;border-radius:16px;padding:10px;font:12px/1.45 system-ui,sans-serif;
box-shadow:0 8px 30px rgba(190,90,115,.35);box-sizing:border-box}
#ck-panel *{box-sizing:border-box}
#ck-panel h3{margin:0;font-size:13px}
#ck-panel label{display:block;margin:6px 0 2px;color:#8a5a68;font-size:11px;font-weight:700}
#ck-panel input[type=text],#ck-panel input[type=number],#ck-panel select{width:100%;padding:7px;
border-radius:9px;border:1px solid #f0c3cd;background:#fff;color:#4a2c35;font-size:14px}
#ck-panel .row{display:flex;gap:8px}#ck-panel .row>div{flex:1}
#ck-panel button{cursor:pointer;border:0;border-radius:10px;padding:9px 8px;font-weight:700;width:100%;font-size:13px}
#ck-start{background:#ff7d9c;color:#fff;margin-top:10px}#ck-start.stop{background:#d50000}
#ck-once{background:#f3dbe1;color:#7a3b4c;margin-top:6px}
#ck-request{background:#ff9f43;color:#fff;margin-top:6px}
#ck-schedule-btn{background:#7c5cff;color:#fff;margin-top:6px}#ck-schedule-btn.armed{background:#d50000}
#ck-kw-add{background:#f3dbe1;color:#7a3b4c;margin-top:2px;padding:7px}
.ck-kw-row{display:flex;gap:6px;margin-bottom:6px}
.ck-kw-row input{flex:1;min-width:0}
.ck-kw-qty{width:72px!important;flex:0 0 72px}
.ck-kw-del{width:36px!important;flex:0 0 36px;background:#f3dbe1;color:#7a3b4c;padding:4px 0!important}
#ck-status{margin-top:7px;font-size:11px;color:#8a5a68;min-height:16px;word-break:break-all}
#ck-log{margin-top:6px;height:64px;overflow:auto;background:#fff;border:1px solid #f3dbe1;border-radius:9px;
padding:6px;font-size:11px;white-space:pre-wrap;word-break:break-all}
#ck-panel .chk{display:inline-flex;align-items:center;gap:6px;margin-top:6px;color:#4a2c35;font-size:12px;font-weight:400;
width:calc(50% - 4px);vertical-align:top}
.ck-btn-row{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px}
.ck-btn-row button{width:100%!important;margin-top:0!important}
.ck-sched-row{display:flex;align-items:center;gap:8px;margin-top:8px;clear:both}
.ck-sched-row label{margin:0;white-space:nowrap}
.ck-sched-row input{flex:1;width:auto!important}
#ck-panel .ck-head{display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:grab;
position:sticky;top:-10px;background:#fff5f7;z-index:2;padding:4px 0;touch-action:none;
user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
#ck-panel .ck-head:active{cursor:grabbing}
#ck-panel .ck-head h3{pointer-events:none}
#ck-panel.dragging{opacity:.96;box-shadow:0 12px 36px rgba(190,90,115,.5)}
#ck-toggle{width:36px!important;flex:0 0 36px;padding:4px 0!important;background:#f3dbe1;color:#7a3b4c;font-size:16px}
#ck-panel.collapsed{width:auto;min-width:210px}
#ck-panel.collapsed>*:not(.ck-head){display:none!important}
#ck-panel.collapsed .ck-head h3{white-space:nowrap}
.ck-ver{font-size:11px;font-weight:700;color:#fff;background:#ff7d9c;border-radius:8px;padding:1px 7px;vertical-align:1px}
.ck-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#c9a3ad;margin-right:5px}
.ck-dot.on{background:#00c853;box-shadow:0 0 8px #00c853}
@media (max-height:740px){#ck-log{height:50px}}
</style>
<div class="ck-head" id="ck-head" title="ドラッグで移動 / タップで開閉 / ダブルクリックで右下に戻す"><h3><span class="ck-dot" id="ck-dot"></span>ちいかわ 内部API検知 <span class="ck-ver">v${VERSION}</span></h3><button id="ck-toggle" type="button" title="開く / 閉じる">－</button></div>
<label>キーワード検索欄（各欄に数量1〜10・空欄は無視）</label>
<div id="ck-kws"></div>
<button id="ck-kw-add" type="button">＋ キーワード検索欄を追加</button>
<label>対象コレクション（空欄=全商品／開いてるコレクション）</label>
<input type="text" id="ck-collection" placeholder="例: nuigurumi-mascot（URL貼り付け可）">
<div class="row">
<div><label>除外キーワード（任意）</label><input type="text" id="ck-exclude" placeholder="例: セット 再販"></div>
<div><label>価格上限 円（0=無制限）</label><input type="number" id="ck-maxprice" min="0" step="100" inputmode="numeric"></div>
</div>
<div class="row">
<div><label>検知間隔 ms</label><input type="number" id="ck-interval" min="300" step="100"></div>
<div><label>キーワード一致方式</label>
<select id="ck-mode"><option value="any">いずれかを含む</option><option value="all">すべてを含む</option></select></div>
</div>
<label class="chk"><input type="checkbox" id="ck-worker"> 経路A: WorkerでAPIポーリング（推奨）</label>
<label class="chk"><input type="checkbox" id="ck-intercept"> 経路B: サイトの内部API通信を傍受</label>
<label class="chk"><input type="checkbox" id="ck-collection-on"> コレクションAPIで検知（/collections/…/products.json）</label>
<label class="chk"><input type="checkbox" id="ck-all"> 全商品API(/products.json)も安全網で監視</label>
<label class="chk"><input type="checkbox" id="ck-clear"> 検知したら先にカート内を全削除してから投入</label>
<label class="chk"><input type="checkbox" id="ck-fallback"> 在庫・購入制限で弾かれたら数量を下げて確保を優先</label>
<label class="chk"><input type="checkbox" id="ck-auto"> ページを開いたら自動で監視開始</label>
<div class="ck-sched-row"><label>予約時刻（時間指定）</label>
<input type="text" id="ck-schedule" inputmode="numeric" placeholder="11:00"></div>
<div class="ck-btn-row">
<button id="ck-start" type="button">▶ 今すぐ検知スタート</button>
<button id="ck-schedule-btn" type="button">⏰ 予約検知（指定時刻に自動開始）</button>
</div>
<div class="ck-btn-row">
<button id="ck-request" type="button">🚀 リクエスト購入（60秒バースト）</button>
<button id="ck-once" type="button">今すぐ1回だけAPIチェック</button>
</div>
<div id="ck-status">待機中（検知はAPI応答のみ・決済の支払いは手動です）</div>
<div id="ck-log"></div>`;
    document.documentElement.appendChild(panel);
    panel.addEventListener('wheel', (e) => {
      const canUp = panel.scrollTop > 0;
      const canDown = panel.scrollTop + panel.clientHeight < panel.scrollHeight - 1;
      if ((!canUp && !canDown) || (e.deltaY < 0 && !canUp) || (e.deltaY > 0 && !canDown)) e.preventDefault();
      e.stopPropagation();
    }, { passive: false });
    panel.addEventListener('touchmove', (e) => { e.stopPropagation(); }, { passive: true });

    const $ = id => panel.querySelector('#' + id);
    el = { kws: $('ck-kws'), kwAdd: $('ck-kw-add'), interval: $('ck-interval'), mode: $('ck-mode'),
      worker: $('ck-worker'), intercept: $('ck-intercept'), all: $('ck-all'),
      collection: $('ck-collection'), collectionOn: $('ck-collection-on'),
      fallback: $('ck-fallback'), clear: $('ck-clear'), auto: $('ck-auto'), start: $('ck-start'),
      request: $('ck-request'), exclude: $('ck-exclude'), maxPrice: $('ck-maxprice'), schedule: $('ck-schedule'), scheduleBtn: $('ck-schedule-btn'), status: $('ck-status'), log: $('ck-log'), dot: $('ck-dot') };

    // キーワード検索欄: デフォルト2欄・＋ボタンで追加（最大10欄）・×で削除（最低2欄は残す）
    const addKwRow = (value, qty) => {
      const rows = el.kws.querySelectorAll('.ck-kw-row');
      if (rows.length >= 10) { log('キーワード検索欄は最大10欄までです'); return null; }
      const row = document.createElement('div'); row.className = 'ck-kw-row';
      const inp = document.createElement('input'); inp.type = 'text'; inp.className = 'ck-kw-input';
      inp.placeholder = 'キーワード' + (rows.length + 1) + '（例: うさぎ マスコット）'; inp.value = value || '';
      inp.addEventListener('change', save); inp.addEventListener('input', save);
      const sel = document.createElement('select'); sel.className = 'ck-kw-qty'; sel.title = 'このキーワードの数量（1〜10）';
      for (let n = 1; n <= MAX_QTY; n++) {
        const o = document.createElement('option'); o.value = String(n); o.textContent = n + '個'; sel.appendChild(o);
      }
      sel.value = String(clampQty(qty));
      sel.addEventListener('change', save);
      const del = document.createElement('button'); del.type = 'button'; del.className = 'ck-kw-del';
      del.textContent = '×'; del.title = 'この欄を削除';
      del.addEventListener('click', () => {
        const rs = el.kws.querySelectorAll('.ck-kw-row');
        if (rs.length <= 2) { inp.value = ''; } else { row.remove(); }
        save();
      });
      row.appendChild(inp); row.appendChild(sel); row.appendChild(del); el.kws.appendChild(row);
      return inp;
    };
    (() => {
      const init = state.kwItems.slice();
      while (init.length < 2) init.push({ kw: '', qty: 1 });
      init.slice(0, 10).forEach(it => addKwRow(it.kw, it.qty));
    })();
    el.collection.addEventListener('change', save); el.collection.addEventListener('input', save);
    el.schedule.addEventListener('change', save); el.schedule.addEventListener('input', save);
    el.exclude.addEventListener('change', save); el.exclude.addEventListener('input', save);
    el.maxPrice.addEventListener('change', save); el.maxPrice.addEventListener('input', save);
    el.kwAdd.addEventListener('click', () => { const inp = addKwRow('', 1); if (inp) inp.focus(); });

    el.interval.value = String(state.interval); el.mode.value = state.matchMode;
    el.worker.checked = !!state.useWorker; el.intercept.checked = !!state.useIntercept;
    el.all.checked = !!state.useAll; el.collectionOn.checked = !!state.useCollection;
    el.collection.value = state.collection || ''; el.schedule.value = state.scheduleTime || '11:00'; el.exclude.value = state.excludeKw || ''; el.maxPrice.value = String(state.maxPrice || 0); el.fallback.checked = !!state.fallbackQty; el.clear.checked = !!state.clearCartFirst; el.auto.checked = !!state.autoStart;
    [el.interval, el.mode, el.worker, el.intercept, el.all, el.collectionOn, el.fallback, el.clear, el.auto]
      .forEach(x => x.addEventListener('change', save));
    el.start.addEventListener('click', () => {
      if (state.running) { stop(); log('監視を停止しました'); }
      else { disarmSchedule(); start(); }
    });
    el.scheduleBtn.addEventListener('click', () => {
      if (state.armedTarget) { stop(); log('⏰ 予約検知を解除しました'); }
      else armSchedule();
    });

    // 開閉トグル＋ドラッグ移動: ヘッダーを掴んで自由に移動できる。
    // タップ（ほぼ動かさない）=開閉、ドラッグ=移動、ダブルクリック=右下に戻す。
    // 閉じても監視は止まらない。開閉状態と位置は保存される。
    (() => {
      const head = panel.querySelector('#ck-head'), tog = panel.querySelector('#ck-toggle');
      const clampPos = () => {
        if (!panel.style.left) return; // 未移動（右下固定）の間は何もしない
        const w = panel.offsetWidth, h = Math.min(panel.offsetHeight, window.innerHeight);
        const x = Math.min(Math.max(0, parseFloat(panel.style.left) || 0), Math.max(0, window.innerWidth - w));
        const y = Math.min(Math.max(0, parseFloat(panel.style.top) || 0), Math.max(0, window.innerHeight - h));
        panel.style.left = x + 'px'; panel.style.top = y + 'px';
      };
      const applyPos = (x, y) => {
        panel.style.right = 'auto'; panel.style.bottom = 'auto';
        panel.style.left = x + 'px'; panel.style.top = y + 'px';
        clampPos();
      };
      const setC = (c) => {
        panel.classList.toggle('collapsed', c);
        if (tog) tog.textContent = c ? '＋' : '－';
        store.set('collapsed', c);
        clampPos(); // 開いて大きくなっても画面外にはみ出さないように
      };
      if (tog) tog.addEventListener('click', (ev) => { ev.stopPropagation(); setC(!panel.classList.contains('collapsed')); });
      setC(!!store.get('collapsed', false));
      // 保存済みの位置を復元（画面サイズが変わっていてもクランプで収める）
      const savedPos = store.get('panelPos', null);
      if (savedPos && isFinite(savedPos.x) && isFinite(savedPos.y)) applyPos(savedPos.x, savedPos.y);
      window.addEventListener('resize', clampPos);

      let drag = null, suppressClickUntil = 0;
      head.addEventListener('pointerdown', (e) => {
        if (e.target === tog) return;
        const r = panel.getBoundingClientRect();
        drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, left: r.left, top: r.top, moved: false };
        try { head.setPointerCapture(e.pointerId); } catch (_) {}
      });
      head.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) < 5) return; // タップとドラッグの境目
        drag.moved = true;
        panel.classList.add('dragging');
        applyPos(drag.left + dx, drag.top + dy);
        e.preventDefault();
      });
      const endDrag = (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        if (drag.moved) {
          suppressClickUntil = Date.now() + 350; // ドラッグ直後のclickで開閉しない
          store.set('panelPos', { x: parseFloat(panel.style.left) || 0, y: parseFloat(panel.style.top) || 0 });
        }
        drag = null;
        panel.classList.remove('dragging');
      };
      head.addEventListener('pointerup', endDrag);
      head.addEventListener('pointercancel', endDrag);
      head.addEventListener('click', (e) => {
        if (e.target === tog || Date.now() < suppressClickUntil) return;
        setC(!panel.classList.contains('collapsed'));
      });
      head.addEventListener('dblclick', (e) => {
        if (e.target === tog) return;
        panel.style.left = ''; panel.style.top = ''; panel.style.right = ''; panel.style.bottom = '';
        store.set('panelPos', null);
        log('パネル位置を右下に戻しました');
      });
    })();

    $('ck-once').addEventListener('click', async () => {
      save();
      if (!keywords().length) { log('⚠ キーワードを1つ以上入力してください（未入力では誤購入防止のため動きません）'); return; }
      log('手動APIチェック…');
      const wasRunning = state.running;
      if (!wasRunning) state.running = true; // 1回チェックでも検知→投入まで進める
      learnFromPage();
      await pollOnce('手動');
      await deepScan('手動');
      void fastPollOnce();
      if (!wasRunning && !state.buying) state.running = false;
    });
    el.request.addEventListener('click', () => {
      save(); disarmSchedule();
      if (!keywords().length) { log('⚠ キーワードを1つ以上入力してください（未入力では誤購入防止のため動きません）'); return; }
      const items = kwItems();
      log('🚀 リクエスト購入: ' + items.map(x => x.kw + '×' + x.qty + '個').join(' / ') +
        '（' + (state.matchMode === 'any' ? 'いずれかを含む' : 'すべてを含む') + '）検知次第カート投入→決済画面へ。支払いは手動です');
      if (!state.running) start();
      if (state.running) { startBurst(60); void deepScan('リクエスト'); }
    });

    log('準備完了 v' + VERSION + ' by Muse。検知トリガーは内部APIのJSON応答のみです。');
    learnCurrentProductPage();
    const savedArm = +store.get('armedTarget', 0);
    if (savedArm > Date.now() && keywords().length) {
      log('⏰ 保存されていた予約検知を復元します');
      armSchedule(savedArm);
    } else if (savedArm) store.set('armedTarget', 0);
    if (state.autoStart) start();
  }

  function save() {
    if (!el.kws) return;
    state.kwItems = Array.from(el.kws.querySelectorAll('.ck-kw-row')).map(r => ({
      kw: r.querySelector('.ck-kw-input').value.trim(),
      qty: clampQty(r.querySelector('.ck-kw-qty').value),
    }));
    state.interval = Math.max(300, parseInt(el.interval.value, 10) || 500);
    state.matchMode = el.mode.value; state.useWorker = el.worker.checked;
    state.useIntercept = el.intercept.checked; state.useAll = el.all.checked; state.useCollection = el.collectionOn.checked;
    state.collection = el.collection.value.trim(); state.scheduleTime = el.schedule.value.trim();
    state.excludeKw = el.exclude.value.trim(); state.maxPrice = Math.max(0, parseInt(el.maxPrice.value, 10) || 0);
    state.fallbackQty = el.fallback.checked; state.clearCartFirst = el.clear.checked; state.autoStart = el.auto.checked;
    Object.entries({ kwItems: state.kwItems, interval: state.interval, matchMode: state.matchMode,
      useWorker: state.useWorker, useIntercept: state.useIntercept, useAll: state.useAll,
      useCollection: state.useCollection, collection: state.collection, scheduleTime: state.scheduleTime,
      excludeKw: state.excludeKw, maxPrice: state.maxPrice,
      fallbackQty: state.fallbackQty, clearCartFirst: state.clearCartFirst, autoStart: state.autoStart })
      .forEach(([k, v]) => store.set(k, v));
    if (state.worker) postConfig();
  }

  function log(msg) {
    if (!el.log) { console.log('[CK]', msg); return; }
    const t = new Date();
    const ts = t.toTimeString().slice(0, 8) + '.' + String(t.getMilliseconds()).padStart(3, '0');
    el.log.textContent += '[' + ts + '] ' + msg + '\n';
    el.log.scrollTop = el.log.scrollHeight;
    el.status.textContent = msg;
  }
  function beep() { try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [880, 1320].forEach((f, i) => { const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; o.connect(g); g.connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.12); o.stop(ctx.currentTime + i * 0.12 + 0.15); });
  } catch (_) {} }

  // ---------- 候補学習（単品JSON高速経路用） ----------
  state.candidates = (() => { try { return new Map(JSON.parse(store.get('candidates', '[]'))); } catch (_) { return new Map(); } })();
  function learnCandidate(p) {
    if (!p || !p.handle) return;
    if (state.candidates.has(p.handle)) return;
    state.candidates.set(p.handle, { title: p.title || '' });
    // 古い候補が溜まって高速経路を圧迫しないよう直近12件だけ保持
    while (state.candidates.size > 12) state.candidates.delete(state.candidates.keys().next().value);
    try { store.set('candidates', JSON.stringify([...state.candidates])); } catch (_) {}
    log('📌 候補を学習: ' + (p.title || p.handle) + '（単品APIで高速監視します）');
  }
  // 商品ページを開いている場合は、その商品を候補として先に学習しておく
  async function learnCurrentProductPage() {
    const m = location.pathname.match(/\/products\/([^/?#]+)/);
    if (!m) return;
    try {
      const r = await fetch('/products/' + m[1] + '.js?_ck=learn', { cache: 'no-store', credentials: 'same-origin' });
      if (!r.ok) return;
      const p = await r.json();
      if (matchInfo(p)) learnCandidate(p);
      else log('この商品ページ: ' + (p.title || m[1]) + '（キーワード一致なし。欄に入力すると候補になります）');
    } catch (_) {}
  }

  // ---------- 共通: API商品リストを受けて検知判定 ----------
  const noStockLogAt = new Map(); // 一致したが在庫なし、のログ抑制（商品ごと60秒に1回）
  function handleApiProducts(products, source) {
    const stats = { total: Array.isArray(products) ? products.length : 0, matched: 0, inStock: 0 };
    if (!state.running || state.buying || !Array.isArray(products)) return stats;
    for (const p of products) {
      if (!p || state.seen.has(p.id)) continue;
      const info = matchInfo(p);
      if (!info) continue;
      stats.matched++;
      learnCandidate(p);
      const variant = chooseVariant(p, info.kw);
      if (!variant && state.maxPrice > 0 &&
          (p.variants || []).some(v => v.available === true && priceYen(v) > state.maxPrice)) {
        const pk = 'price:' + (p.handle || p.id);
        if (Date.now() - (noStockLogAt.get(pk) || 0) > 60000) {
          noStockLogAt.set(pk, Date.now());
          log('💴 一致したが価格上限（' + state.maxPrice + '円）を超えるため買いません: ' + (p.title || p.handle));
        }
        continue;
      }
      if (variant) {
        stats.inStock++;
        if (Date.now() < state.buyNotBefore) {
          const wk = 'wait:' + (p.handle || p.id);
          if (Date.now() - (noStockLogAt.get(wk) || 0) > 60000) {
            noStockLogAt.set(wk, Date.now());
            log('⏰ 一致・在庫あり（予約時刻まで待機中）: ' + (p.title || p.handle));
          }
          return stats;
        }
        void buy(p, variant, source, info.qty, info.kw); return stats;
      }
      // suggest等でバリアント情報が無いが在庫あり表示のものは、商品JSONで即解決
      if (!(p.variants || []).length && p.handle && p.available !== false) {
        stats.inStock++;
        void resolveAndBuy(p, source, info);
        return stats;
      }
      const key = p.handle || p.id;
      if (Date.now() - (noStockLogAt.get(key) || 0) > 60000) {
        noStockLogAt.set(key, Date.now());
        log('🔍 キーワード一致（在庫なし・監視継続）: ' + (p.title || key) + '［' + source + '］');
      }
    }
    return stats;
  }
  async function resolveAndBuy(p, source, info) {
    if (state.buying) return;
    try {
      const r = await fetch('/products/' + encodeURIComponent(p.handle) + '.js?_ck=resolve',
        { cache: 'no-store', credentials: 'same-origin' });
      if (!r.ok) return;
      const full = await r.json();
      const variant = chooseVariant(full, info.kw);
      if (variant) void buy(full, variant, source + ':解決', info.qty, info.kw);
    } catch (_) {}
  }

  // ---------- 高速経路: 候補の単品JSONだけを並列で叩く ----------
  async function fastPollOnce() {
    if (!state.running || state.buying || state.backoffMs) return;
    if (state.fastInFlight >= 3) return;
    const cands = [...state.candidates].slice(-4);
    if (!cands.length) {
      // 候補がまだ無い間は、軽い検索APIだけで探索する
      if (state.fastInFlight >= 1) return;
      if (Date.now() - state.lastSuggestFastAt < 250) return;
      state.lastSuggestFastAt = Date.now();
    }
    state.fastInFlight++;
    try {
      if (cands.length) {
        await Promise.allSettled(cands.map(([handle]) =>
          fetch('/products/' + encodeURIComponent(handle) + '.js?_ck=fast&_=' + Date.now(),
            { cache: 'no-store', credentials: 'same-origin' })
            .then(r => {
              if (r.status === 429 || r.status === 503) { noteRateLimit(r); throw new Error('rate'); }
              return r.ok ? r.json() : null;
            })
            .then(full => {
              if (!full || state.buying || !state.running) return;
              const info = matchInfo(full);
              if (!info) { // キーワード変更で対象外になった候補は外す
                state.candidates.delete(handle);
                try { store.set('candidates', JSON.stringify([...state.candidates])); } catch (_) {}
                return;
              }
              const variant = chooseVariant(full, info.kw);
              if (variant) void buy(full, variant, '高速:単品', info.qty, info.kw);
            })
            .catch(() => {})));
      } else {
        await Promise.allSettled(suggestKeywords().map(kw =>
          fetchSuggest(kw)
            .then(d => d && handleApiProducts(d.resources && d.resources.results && d.resources.results.products, '高速:suggest'))
            .catch(() => {})));
      }
      state.fastChecks++;
      if (el.status && state.running && Date.now() - state.lastFastStatusAt >= 250) {
        state.lastFastStatusAt = Date.now();
        el.status.textContent = '高速監視中… 単品チェック ' + state.fastChecks + '回 / 全体 ' + state.checks + '回 / 候補' + state.candidates.size + '件';
      }
      // バースト中は完了直後に次を回して密度を保つ
      if (state.burstUntil > Date.now() && state.running && !state.buying) {
        setTimeout(() => void fastPollOnce(), 30);
      }
    } finally { state.fastInFlight--; }
  }

  function suggestUrl(kw, prefix) {
    return ORIGIN + (prefix || '') + '/search/suggest.json?q=' + encodeURIComponent(kw) +
      '&resources[type]=product&resources[limit]=10&resources[options][unavailable_products]=show&_ck=poll';
  }
  // 検索APIは店舗の言語が非対応だと417を返す。その場合は/enを試し、両方駄目なら今後使わない
  async function fetchSuggest(kw) {
    if (state.suggestPrefix === null) return null;
    const prefixes = state.suggestPrefix === undefined ? ['', '/en'] : [state.suggestPrefix];
    for (const prefix of prefixes) {
      const r = await fetch(suggestUrl(kw, prefix), { cache: 'no-store', credentials: 'same-origin' });
      if (r.status === 429 || r.status === 503) { noteRateLimit(r); throw new Error('HTTP ' + r.status); }
      if (r.status === 417) continue;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (state.suggestPrefix === undefined) {
        state.suggestPrefix = prefix;
        log('検索API: ' + (prefix || '通常') + ' で利用可能です');
        postConfig();
      }
      return r.json();
    }
    state.suggestPrefix = null;
    log('⚠ 検索APIはこの店舗の言語では使えないため停止します（全件スキャン＋コレクションで検知します）');
    postConfig();
    return null;
  }
  function noteRateLimit(r) {
    const ra = parseInt(r.headers && r.headers.get && r.headers.get('Retry-After'), 10);
    state.backoffMs = ra > 0 ? Math.min(30000, ra * 1000)
      : Math.min(5000, (state.backoffMs || 1000) * 2);
    log('⚠ レート制限（HTTP ' + r.status + '）。' + state.backoffMs + 'ms待機してから再開します');
    setTimeout(() => { state.backoffMs = 0; }, state.backoffMs);
  }

  // ---------- 二重投入防止 ----------
  state.lockOwner = 'tab-' + Math.random().toString(36).slice(2) + Date.now();
  function acquireLock(variantId) {
    try {
      const key = 'ck_lock_' + variantId; const now = Date.now();
      const cur = JSON.parse(localStorage.getItem(key) || 'null');
      if (cur && cur.until > now && cur.owner !== state.lockOwner) return false;
      localStorage.setItem(key, JSON.stringify({ owner: state.lockOwner, until: now + 20000 }));
      const again = JSON.parse(localStorage.getItem(key) || 'null');
      return again && again.owner === state.lockOwner;
    } catch (_) { return true; }
  }
  function releaseLock(variantId) {
    try {
      const key = 'ck_lock_' + variantId;
      const cur = JSON.parse(localStorage.getItem(key) || 'null');
      if (cur && cur.owner === state.lockOwner) localStorage.removeItem(key);
    } catch (_) {}
  }
  async function getCart() {
    const r = await fetch('/cart.js?_ck=cartcheck',
      { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('cart.js HTTP ' + r.status);
    return r.json();
  }
  const cartQtyOf = (cart, variantId) =>
    (cart.items || []).filter(i => i.variant_id === variantId).reduce((a, i) => a + i.quantity, 0);

  function goCheckout(reason) {
    if (state.batchTimer) { clearTimeout(state.batchTimer); state.batchTimer = null; }
    stopBurst(); stopWorker(); state.running = false;
    if (el.dot) el.dot.classList.remove('on');
    log('決済画面へ移動します' + (reason ? '（' + reason + '）' : '') + '。支払いは手動でお願いします');
    location.assign(CHECKOUT_URL);
  }
  async function buy(product, variant, source, wantQty, kw) {
    wantQty = clampQty(wantQty);
    if (state.buying) return;
    if (Date.now() < state.buyNotBefore) return; // 予約時刻までは候補学習のみ
    if (!acquireLock(variant.id)) { log('🔒 他タブが同じ商品を投入中。二重投入を防止しました'); return; }
    state.buying = true; state.seen.add(product.id);
    // 監視は止めない（複数欄の残りをそのまま探し続ける）。停止は決済移動時
    let navigated = false;
    try {
      log('🎯 API検知［' + source + '］: ' + product.title +
        (variant.title && variant.title !== 'Default Title' ? ' / ' + variant.title : '') +
        ' ×' + wantQty + '個');
      beep();

      // 検知したら先にカート内を全削除（古い商品が残ったまま決済に行かないように）
      // 複数欄まとめて投入の2つ目以降では消さない
      if (state.clearCartFirst && !state.batchCleared) {
        state.batchCleared = true;
        try {
          const cr = await fetch('/cart/clear.js', { method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: '{}' });
          if (cr.ok) log('🗑 カート内を全削除しました');
          else log('⚠ カート全削除に失敗 HTTP ' + cr.status + '（そのまま投入を続けます）');
        } catch (e) { log('⚠ カート全削除エラー: ' + e.message + '（そのまま投入を続けます）'); }
      }

      // 事前確認: 入れるのは不足分だけ（選択数量を超えない）
      let existing = 0, verifiedByResponse = false;
      try { existing = cartQtyOf(await getCart(), variant.id); }
      catch (e) { log('カート事前確認に失敗（0個として続行）: ' + e.message); }
      const toAdd = wantQty - existing;
      if (toAdd <= 0) {
        log('✅ 既にカートに ' + existing + '個（選択' + wantQty + '個）入っています。追加投入しません');
      } else {
        if (existing > 0) log('カートに既に ' + existing + '個 → 不足分 ' + toAdd + '個だけ投入します');
        let qty = toAdd, added = false;
        while (qty >= 1) {
          try {
            const res = await fetch(CART_ADD_URL, { method: 'POST', credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
              body: JSON.stringify({ items: [{ id: variant.id, quantity: qty }] }) });
            if (res.ok) {
              added = true; log('✅ カート投入成功（今回' + qty + '個）');
              try {
                const aj = await res.clone().json();
                const aq = (aj.items || []).filter(i => i.variant_id === variant.id)
                  .reduce((a, i) => a + i.quantity, 0);
                if (aq > 0 && aq <= wantQty) verifiedByResponse = true;
                else if (aq > wantQty) log('投入応答で数量超過を確認（' + aq + '個）→ 照合で切り戻します');
              } catch (_) {}
              break;
            }
            const body = await res.text();
            log('投入失敗 HTTP ' + res.status + '（' + qty + '個） ' + body.slice(0, 140));
            // 在庫不足・1人あたり購入制限（422）は数量を下げて確保を優先
            if (res.status === 422 && state.fallbackQty && qty > 1) { qty--; continue; }
            break;
          } catch (e) { log('通信エラー: ' + e.message); break; }
        }
        if (!added) {
          log('❌ 投入できませんでした（在庫切れ等）。監視を自動で再開します');
          state.seen.delete(product.id);
          state.buying = false;
          releaseLock(variant.id);
          start(); // 次の再販・在庫復活をそのまま待ち続ける
          return;
        }
      }

      // 投入後照合: 選択数量を超えていたら切り戻す
      // （投入応答で確認済みの新規投入は照合を省略し最速で決済へ）
      if (verifiedByResponse && existing === 0) {
        log('カート数量OK（投入応答で確認済み・追加照合を省略して即決済へ）');
      } else {
        try {
          const nowQty = cartQtyOf(await getCart(), variant.id);
          if (nowQty > wantQty) {
            log('⚠ カートが ' + nowQty + '個（選択' + wantQty + '個超過）→ ' + wantQty + '個に切り戻します');
            await fetch('/cart/change.js', { method: 'POST', credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: variant.id, quantity: wantQty }) });
          } else {
            log('カート数量OK: ' + nowQty + '個（選択' + wantQty + '個以内）');
          }
        } catch (e) { log('投入後照合に失敗: ' + e.message); }
      }

      // 複数欄まとめて投入: 残りの欄があれば最大5秒待ってから決済へ
      state.boughtKws.add(kw || '');
      const fields = kwItems();
      const remaining = state.matchMode === 'any'
        ? fields.filter(x => !state.boughtKws.has(x.kw)) : [];
      if (remaining.length) {
        log('🧺 残り' + remaining.length + '欄（' + remaining.map(x => x.kw).join('、') +
          '）を最大5秒待ちます。見つかれば同じカートに追加します');
        if (!state.batchTimer) {
          state.batchTimer = setTimeout(() => {
            state.batchTimer = null;
            if (state.boughtKws.size && !state.buying) goCheckout('残りの欄が見つからなかったため');
          }, 5000);
        }
        return; // 監視継続（finallyでbuying解除）
      }
      navigated = true;
      goCheckout(fields.length > 1 ? '全' + fields.length + '欄そろいました' : '');
    } finally {
      releaseLock(variant.id);
      if (!navigated) state.buying = false;
    }
  }

  // ---------- バーストモード（リクエスト購入: 60秒間だけ高速連続チェック） ----------
  function startBurst(seconds) {
    const dur = (seconds || 60) * 1000;
    const wasActive = state.burstUntil > Date.now();
    state.burstUntil = Date.now() + dur;
    if (wasActive) { log('🚀 バーストモード延長（残り' + (seconds || 60) + '秒）'); return; }
    log('🚀 バーストモード開始: ' + (seconds || 60) + '秒間・候補の単品APIを100ms間隔で連続チェックします（候補' +
      state.candidates.size + '件' + (state.candidates.size ? '' : '・候補なしのため検索APIで探索します') + '）');
    fetch('/cart.js?_ck=warm', { cache: 'no-store', credentials: 'same-origin' }).catch(() => {});
    void fastPollOnce();
    void burstTick();
  }
  function burstTick() {
    if (!state.running || state.buying) { state.burstUntil = 0; return; }
    if (Date.now() > state.burstUntil) { log('バーストモード終了（通常監視に戻ります）'); return; }
    void fastPollOnce();
    if (Date.now() - state.lastHeavyBurstAt >= 2000) {
      state.lastHeavyBurstAt = Date.now();
      void pollOnce('バースト');
    }
    state.burstTimer = setTimeout(burstTick, state.backoffMs || 100);
  }
  function stopBurst() {
    state.burstUntil = 0;
    if (state.burstTimer) clearTimeout(state.burstTimer);
    state.burstTimer = null;
  }

  // ---------- ページから候補学習 ----------
  // 全商品API・検索APIに載らない商品（コレクションページにだけ出る等）でも、
  // 開いているページの商品リンク＋カード文言から候補を学習して単品API監視に回す
  function learnFromPage() {
    if (!keywords().length) return 0;
    let learned = 0;
    const seenHandle = new Set();
    const consider = (handle, title) => {
      if (!handle || seenHandle.has(handle) || state.candidates.has(handle)) return;
      if (matchInfo({ title: title || '', handle })) {
        seenHandle.add(handle);
        learnCandidate({ handle, title: (title || handle).slice(0, 80) });
        learned++;
      }
    };
    // JSON-LD（ItemList等）
    document.querySelectorAll('script[type="application/ld+json"]').forEach(sc => {
      try {
        const walk = (o) => {
          if (!o || typeof o !== 'object') return;
          const url = o.url || o['@id'] || '';
          const m = String(url).match(/\/products\/([^/?#]+)/);
          if (m && o.name) consider(decodeURIComponent(m[1]), o.name);
          Object.values(o).forEach(walk);
        };
        walk(JSON.parse(sc.textContent));
      } catch (_) {}
    });
    // 商品リンク＋カード文言
    document.querySelectorAll('a[href*="/products/"]').forEach(a => {
      const m = (a.getAttribute('href') || '').match(/\/products\/([^/?#]+)/);
      if (!m) return;
      let card = a.closest('li, article, .card, .grid__item');
      if (!card) { let n = a; for (let i = 0; i < 5 && n.parentElement; i++) { n = n.parentElement;
        if ((n.textContent || '').length > 40 && (n.textContent || '').length < 400) { card = n; break; } } }
      const text = ((a.textContent || '') + ' ' + (card ? card.textContent : '')).replace(/\s+/g, ' ').trim();
      consider(decodeURIComponent(m[1]), text);
    });
    if (learned) log('📌 ページから候補を' + learned + '件学習しました（単品APIで高速監視します）');
    return learned;
  }

  // ---------- 全件スキャン: 先頭250件に入っていない商品も候補学習する ----------
  async function deepScan(reason) {
    const sig = keywords().join('|') + '@' + collectionHandle();
    if (state.deepScanning || state.buying) return;
    if (state.deepScanSig === sig && state.candidates.size) return; // 同じ条件で学習済み
    state.deepScanning = true;
    const base = (state.useCollection && collectionHandle() !== 'all') ? collectionUrl() : ALL_PRODUCTS_URL;
    let total = 0, matched = 0, page = 0;
    log('🔎 全件スキャン開始（' + reason + '）: キーワードに一致する商品を探します…');
    try {
      for (page = 1; page <= 40; page++) {
        if (!state.running || state.buying) break;
        const d = await fetchJson(base + '&page=' + page);
        const products = (d && d.products) || [];
        if (!products.length) { page--; break; }
        total += products.length;
        const st = handleApiProducts(products, '全件スキャンp' + page);
        matched += st.matched;
        if (matched > 0 || state.buying) break;
        if (products.length < 250) break; // 最終ページ
      }
    } catch (e) {
      log('⚠ 全件スキャン中断: ' + e.message);
    }
    // 全商品に載っていない商品は、コレクション側にだけ出ている場合がある
    if (!matched && state.running && !state.buying) {
      try {
        const cd = await fetchJson(ORIGIN + '/collections.json?limit=250');
        const cols = (cd && cd.collections) || [];
        const toks = keywords().flatMap(k => k.split(/\s+/).map(norm)).filter(Boolean);
        cols.sort((a, b) => {
          const score = (c) => toks.filter(t => norm(c.title).includes(t)).length;
          return score(b) - score(a);
        });
        log('🔎 コレクション横断スキャン: ' + cols.length + 'コレクションを確認します…');
        for (const c of cols.slice(0, 80)) {
          if (!state.running || state.buying || matched > 0) break;
          if (!c.handle || c.handle === 'all') continue;
          const d = await fetchJson(ORIGIN + '/collections/' + encodeURIComponent(c.handle) +
            '/products.json?limit=250');
          const products = (d && d.products) || [];
          total += products.length;
          const st = handleApiProducts(products, 'コレクション:' + c.handle);
          matched += st.matched;
          if (matched > 0) log('🔎 コレクション「' + (c.title || c.handle) + '」で一致しました');
        }
      } catch (e) {
        log('⚠ コレクション横断スキャン中断: ' + e.message);
      }
    }
    {
      state.deepScanning = false;
      if (matched > 0) state.deepScanSig = sig;
      log('🔎 全件スキャン終了: ' + Math.max(page, 1) + 'ページ / 合計' + total + '件 / 一致' + matched +
        '件 / 候補' + state.candidates.size + '件' +
        (matched ? '（候補を単品APIで高速監視します）' : '（一致なし。キーワードか対象コレクションを確認してください）'));
    }
  }

  // ---------- 経路C: メインスレッドAPIポーリング ----------
  async function fetchJson(url) {
    const r = await fetch(url + (url.includes('?') ? '&' : '?') + '_ck=poll&_=' + Date.now(),
      { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (r.status === 429 || r.status === 503) { noteRateLimit(r); throw new Error('rate ' + r.status); }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  async function pollOnce(source) {
    if (state.pollInFlight) return;
    state.pollInFlight = true;
    try {
      const jobs = [];
      const diag = [];
      const job = (name, promise) => jobs.push(promise
        .then(st => { diag.push(name + ' ' + (st ? st.total : 0) + '件/一致' + (st ? st.matched : 0)); })
        .catch(e => { diag.push(name + ' エラー(' + e.message + ')'); }));
      const handle = collectionHandle();
      if (state.useCollection && (handle !== 'all' || !state.useAll)) {
        job('コレクション(' + handle + ')', fetchJson(collectionUrl())
          .then(d => handleApiProducts(d.products, source + ':collection:' + handle)));
      }
      if (state.useAll) {
        job('全商品', fetchJson(ALL_PRODUCTS_URL)
          .then(d => handleApiProducts(d.products, source + ':all')));
        // 候補がまだ無い間は、2ページ目以降も1ページずつ巡回して全カタログをカバーする
        if (!state.candidates.size && !state.deepScanning) {
          const page = state.scanPage;
          state.scanPage = page >= 20 ? 2 : page + 1;
          job('巡回p' + page, fetchJson(ALL_PRODUCTS_URL + '&page=' + page)
            .then(d => handleApiProducts(d.products, source + ':scan-p' + page)));
        }
      }
      if (state.suggestPrefix !== null) {
        for (const kw of suggestKeywords()) {
          job('検索「' + kw + '」', fetchSuggest(kw)
            .then(d => d ? handleApiProducts(
              d.resources && d.resources.results && d.resources.results.products, source + ':suggest')
              : { total: 0, matched: 0 }));
        }
      }
      await Promise.allSettled(jobs);
      state.checks++;
      // 手動チェック・初回・20回ごとに、どこを何件見て何件一致したかログに出す
      if (source === '手動' || state.checks === 1 || state.checks % 20 === 0) {
        log('📡 検知状況: ' + diag.join(' / ') +
          '（キーワード: ' + keywords().join('、') + '）');
      }
      if (el.status && state.running) {
        el.status.textContent = 'API監視中… ' + state.checks + '回 / 一致なし / 候補' + state.candidates.size + '件';
      }
    } finally { state.pollInFlight = false; }
  }
  async function loop() {
    if (!state.running) return;
    if (!state.candidates.size) learnFromPage();
    void fastPollOnce();
    await pollOnce('経路C');
    if (!state.running || state.buying) return;
    const base = state.workerAlive ? Math.max(state.interval * 3, 3000) : state.interval;
    state.timer = setTimeout(loop, state.backoffMs || base);
  }

  // ---------- 経路A: Web Worker ポーリング ----------
  function workerSource() {
    return `
      let cfg = null, timer = null, backoff = 0, checks = 0;
      const hit = (products, src) => { if (products && products.length) postMessage({ type: 'data', products, src }); };
      async function tick() {
        if (!cfg) return;
        try {
          const jobs = [];
          if (cfg.collectionUrl) {
            jobs.push(fetch(cfg.collectionUrl + '&_=' + Date.now(),
              { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } })
              .then(r => {
                if (r.status === 429 || r.status === 503) {
                  const ra = parseInt(r.headers.get('Retry-After'), 10);
                  backoff = ra > 0 ? Math.min(30000, ra * 1000) : Math.min(5000, (backoff || 1000) * 2);
                  postMessage({ type: 'rate', ms: backoff });
                  return null;
                }
                backoff = 0;
                return r.ok ? r.json() : null;
              })
              .then(d => d && hit(d.products, '経路A:collection'))
              .catch(() => {}));
          }
          jobs.push(...(cfg.suggestPrefix == null ? [] : (cfg.keywords || []).slice(0, 4)).map(kw => {
            const url = cfg.origin + cfg.suggestPrefix + '/search/suggest.json?q=' + encodeURIComponent(kw) +
              '&resources[type]=product&resources[limit]=10&resources[options][unavailable_products]=show&_=' + Date.now();
            return fetch(url, { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } })
              .then(r => {
                if (r.status === 429 || r.status === 503) {
                  const ra = parseInt(r.headers.get('Retry-After'), 10);
                  backoff = ra > 0 ? Math.min(30000, ra * 1000) : Math.min(5000, (backoff || 1000) * 2);
                  postMessage({ type: 'rate', ms: backoff });
                  return null;
                }
                backoff = 0;
                return r.ok ? r.json() : null;
              })
              .then(d => d && hit(d.resources && d.resources.results && d.resources.results.products, '経路A:suggest'))
              .catch(() => {});
          }));
          await Promise.allSettled(jobs); checks++;
          postMessage({ type: 'tick', checks });
        } catch (e) {}
        timer = setTimeout(tick, backoff || cfg.interval);
      }
      onmessage = (e) => {
        if (e.data.type === 'config') { cfg = e.data.cfg; }
        if (e.data.type === 'start') { cfg = e.data.cfg; clearTimeout(timer); tick(); }
        if (e.data.type === 'stop') { clearTimeout(timer); }
      };`;
  }
  function workerCfg() {
    return { origin: ORIGIN, interval: state.interval, keywords: suggestKeywords(),
      suggestPrefix: state.suggestPrefix === undefined ? null : state.suggestPrefix,
      collectionUrl: state.useCollection ? collectionUrl() : null };
  }
  function postConfig() {
    if (state.worker) state.worker.postMessage({ type: 'config', cfg: workerCfg() });
  }
  function startWorker() {
    if (!state.useWorker) return;
    try {
      if (!state.worker) {
        const url = URL.createObjectURL(new Blob([workerSource()], { type: 'text/javascript' }));
        state.worker = new Worker(url);
        state.worker.onmessage = (e) => {
          if (e.data.type === 'data') handleApiProducts(e.data.products, e.data.src);
          if (e.data.type === 'tick') {
            state.workerAlive = true;
            if (el.status && state.running) {
              el.status.textContent = 'API監視中(Worker)… ' + e.data.checks + '回 / 一致なし / 候補' + state.candidates.size + '件';
            }
          }
          if (e.data.type === 'rate') log('⚠ Worker: レート制限気味。' + e.data.ms + 'ms待機');
        };
        state.worker.onerror = () => { state.workerAlive = false; log('Worker起動失敗。本体ポーリングのみで監視します'); };
      }
      state.worker.postMessage({ type: 'start', cfg: workerCfg() });
      log('経路A: Worker APIポーリング開始');
    } catch (e) { state.workerAlive = false; log('Worker不可: ' + e.message + '（経路Cで監視）'); }
  }
  function stopWorker() { try { state.worker && state.worker.postMessage({ type: 'stop' }); } catch (_) {} }

  // ---------- 経路B: サイト自身の内部API通信を傍受（描画前） ----------
  function injectInterceptor() {
    if (!state.useIntercept) return;
    const code = `
      (function(){
        if (window.__ckHooked) return; window.__ckHooked = true;
        const TARGET = /(products\\.json|\\/products\\/|suggest\\.json|recommendations|\\/search|sections=|\\.js(\\?|$))/i;
        const send = (url, data) => { try { window.postMessage({ __ckApi: true, url: String(url), data }, location.origin); } catch(e){} };
        const parse = (url, text) => { if (!text || String(url).includes('_ck=')) return;
          if (!TARGET.test(String(url))) return;
          try { send(url, JSON.parse(text)); } catch(e){} };
        const of = window.fetch;
        if (of) window.fetch = function(...a){ const url = (a[0] && a[0].url) || a[0];
          return of.apply(this, a).then(r => { try { r.clone().text().then(t => parse(url, t)); } catch(e){} return r; }); };
        const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(m, u){ this.__ckUrl = u; return oo.apply(this, arguments); };
        XMLHttpRequest.prototype.send = function(){ this.addEventListener('load', () => { try { parse(this.__ckUrl, this.responseText); } catch(e){} });
          return os.apply(this, arguments); };
      })();`;
    const s = document.createElement('script');
    s.textContent = code;
    (document.head || document.documentElement).appendChild(s);
    s.remove();
  }
  function extractProducts(data, out) {
    out = out || [];
    if (!data || typeof data !== 'object') return out;
    if (Array.isArray(data.products)) out.push(...data.products);
    const sug = data.resources && data.resources.results && data.resources.results.products;
    if (Array.isArray(sug)) out.push(...sug);
    if (data.id && data.title && (data.variants || data.handle)) out.push(data);
    if (Array.isArray(data)) data.forEach(x => extractProducts(x, out));
    return out;
  }
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !e.data || !e.data.__ckApi) return;
    const products = extractProducts(e.data.data);
    if (products.length) handleApiProducts(products, '経路B:傍受');
  });

  // ---------- 予約検知（時間指定） ----------
  function parseScheduleTime(str) {
    const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    const h = +m[1], mi = +m[2], sec = +(m[3] || 0);
    if (h > 23 || mi > 59 || sec > 59) return null;
    const t = new Date(); t.setHours(h, mi, sec, 0);
    if (t.getTime() <= Date.now() + 1000) t.setDate(t.getDate() + 1); // 過ぎていたら明日
    return t.getTime();
  }
  function fmtRemain(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? h + '時間' : '') + mi + '分' + String(sec).padStart(2, '0') + '秒';
  }
  function disarmSchedule() {
    if (state.armTimer) clearInterval(state.armTimer);
    state.armTimer = null; state.armedTarget = 0; state.buyNotBefore = 0;
    store.set('armedTarget', 0);
    if (el.scheduleBtn) { el.scheduleBtn.textContent = '⏰ 予約検知（指定時刻に自動開始）'; el.scheduleBtn.classList.remove('armed'); }
  }
  function armSchedule(targetOverride) {
    save();
    if (!keywords().length) { log('⚠ キーワードを1つ以上入力してください'); return; }
    const target = targetOverride || parseScheduleTime(state.scheduleTime);
    if (!target) { log('⚠ 予約時刻の形式が違います（例: 11:00）'); return; }
    disarmSchedule();
    state.armedTarget = target; state.buyNotBefore = target;
    store.set('armedTarget', target);
    const tstr = new Date(target).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    log('⏰ 予約検知セット: ' + tstr + ' に自動開始します（あと' + fmtRemain(target - Date.now()) +
      '）。それまでは候補学習のみで購入しません。このページを開いたままにしてください');
    if (el.scheduleBtn) { el.scheduleBtn.textContent = '⏰ 予約検知中…（タップで解除）'; el.scheduleBtn.classList.add('armed'); }
    if (!state.running) start();
    // 事前確認: 候補が学習できているかを先に報告する（時刻になってから探し始めない）
    void (async () => {
      learnFromPage();
      const waitStart = Date.now();
      while (state.deepScanning && Date.now() - waitStart < 90000) {
        await new Promise(r => setTimeout(r, 500));
      }
      if (!state.armedTarget) return;
      const titles = [...state.candidates.values()].map(c => c.title).filter(Boolean);
      if (state.candidates.size) {
        log('✅ 事前確認OK: 候補' + state.candidates.size + '件を単品APIで監視中' +
          (titles.length ? '（' + titles.slice(0, 3).join(' / ') + '）' : '') +
          '。予約時刻に在庫が出れば即投入します');
      } else {
        log('⚠ 事前確認: 候補がまだ見つかっていません。キーワードの表記・対象コレクションを確認するか、対象商品が出ているコレクションページを開いたままにしてください（予約時刻まで探索は続けます）');
      }
    })();
    let warmed = false;
    state.armTimer = setInterval(() => {
      const remain = state.armedTarget - Date.now();
      if (remain <= 30000 && !warmed) {
        warmed = true;
        learnFromPage();
        fetch('/cart.js?_ck=warm', { cache: 'no-store', credentials: 'same-origin' }).catch(() => {});
        log('⏰ まもなく予約時刻です（残り' + fmtRemain(remain) + '）');
      }
      if (remain <= 0) {
        const at = state.armedTarget;
        disarmSchedule();
        log('⏰ 予約時刻になりました（' + new Date(at).toLocaleTimeString('ja-JP') +
          '）。在庫がなければそのまま3分間継続して検知します');
        beep();
        if (!state.running) start();
        startBurst(180);
        void pollOnce('予約時刻');
        void deepScan('予約時刻');
        // 3分経っても買えていなければ予約検知を終了する
        state.scheduleStopTimer = setTimeout(() => {
          if (state.running && !state.buying && !state.boughtKws.size) {
            stop();
            log('⏰ 予約時刻から3分経過。在庫がなかったため予約検知を終了しました（続けたい場合は今すぐ検知を押してください）');
          }
        }, 180000);
        return;
      }
      if (el.status) el.status.textContent = '⏰ 予約検知 待機中… あと' + fmtRemain(remain) + ' / 候補' + state.candidates.size + '件';
    }, 250);
  }

  // ---------- 開始 / 停止 ----------
  function start() {
    save();
    if (state.running) return;
    if (!keywords().length) {
      log('⚠ キーワードを1つ以上入力してください（未入力では誤購入防止のため動きません）');
      return;
    }
    state.running = true; state.checks = 0; state.fastChecks = 0; state.seen.clear();
    state.boughtKws.clear(); state.batchCleared = false;
    if (state.batchTimer) { clearTimeout(state.batchTimer); state.batchTimer = null; }
    if (el.dot) el.dot.classList.add('on');
    if (el.start) { el.start.textContent = '■ 監視ストップ'; el.start.classList.add('stop'); }
    log('監視開始［APIのみ］' + kwItems().map(x => x.kw + '×' + x.qty + '個').join(' / ') +
      '（' + (state.matchMode === 'any' ? 'いずれかを含む' : 'すべてを含む') + '）/ コレクション: ' + (state.useCollection ? collectionHandle() : 'OFF') +
      ' / 間隔' + state.interval + 'ms / 候補' + state.candidates.size + '件');
    injectInterceptor();
    startWorker();
    fetch('/cart.js?_ck=warm', { cache: 'no-store', credentials: 'same-origin' }).catch(() => {});
    learnFromPage();
    void loop();
    void deepScan('監視開始');
  }
  function stop() {
    if (state.batchTimer) { clearTimeout(state.batchTimer); state.batchTimer = null; }
    if (state.scheduleStopTimer) { clearTimeout(state.scheduleStopTimer); state.scheduleStopTimer = null; }
    disarmSchedule();
    stopBurst();
    state.running = false;
    if (state.timer) clearTimeout(state.timer);
    stopWorker();
    if (el.dot) el.dot.classList.remove('on');
    if (el.start) { el.start.textContent = '▶ 今すぐ検知スタート'; el.start.classList.remove('stop'); }
  }

  // 決済画面では何もしない（支払いは手動）。パネルも出さない。
  const onCheckout = /^\/(ja\/)?checkouts?\//.test(location.pathname) || location.pathname === '/checkout';
  if (!onCheckout) {
    injectInterceptor();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildUI);
    else buildUI();
  }
})();
