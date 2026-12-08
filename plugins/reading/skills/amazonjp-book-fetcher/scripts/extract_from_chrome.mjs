#!/usr/bin/env node
// Node.js 22以降が必要。npm依存なし — 標準の fetch / WebSocket のみで
// Chrome DevTools Protocol (CDP) に直接接続し、既存のログイン済みChromeから
// 書籍の注文履歴を抽出する。
//
// 設計意図:
// - 決定論的な抽出(日付・ASINの特定)はこのスクリプトで確定させ、LLM側は
//   出力されたJSONの整形・補完だけに専念させる(都度のDOM解釈による不安定さ・
//   トークン消費を避ける)。
// - Amazonの注文履歴ページには配送先・支払い方法・日用品の購入履歴など
//   書籍抽出に不要な機密情報が含まれる。これらはこのNode.jsプロセス内のメモリ
//   上で破棄し、ISBN/ASINと日付・タイトルだけをClaude側に渡す。
// - CDPデバッグ用Chromeの起動は、人間が資格情報を入力する初回ログインとは
//   独立した操作(プロセス起動のみで、資格情報のやり取りを伴わない)。
//   そのため接続できない場合はこのスクリプト自身が同じプロファイルで起動を
//   試みる。初回ログイン(Amazon.co.jpへの手動サインイン)だけは人間が行う。
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const CDP_HTTP = process.env.CHROME_CDP_URL || 'http://localhost:9222';
const targetMonth = process.argv[2]; // 例: "2026-12"。未指定時は直近30日。
const MAX_PAGES = 20;
const MAX_KINDLE_PAGES = 40; // 実機確認時点で全125ページ程度まで存在するため、直近分の取得に足る回数を確保
const KINDLE_PAGE_WAIT_MS = 800;

// SKILL.md「初回セットアップ」と同一のプロファイル・フラグ。
const CDP_PROFILE_DIR = {
    darwin: path.join(os.homedir(), '.cdp-profiles', 'amazon'),
    win32: path.join(os.homedir(), 'cdp-profiles', 'amazon'),
    linux: path.join(os.homedir(), '.config', 'cdp-profiles', 'amazon'),
}[process.platform] || path.join(os.homedir(), '.cdp-profiles', 'amazon');

const CHROME_LAUNCH_ARGS = [
    '--remote-debugging-port=9222',
    `--user-data-dir=${CDP_PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
];

// 候補ごとにspawnを試す。存在しない実行ファイルは'error'イベントが非同期に
// 発生するだけなので、各候補を無条件に試し、後続のCDP接続ポーリングで
// 成否を判断する(どの候補が実際にChromeを起動したかを個別に検知する必要はない)。
function tryLaunchChrome() {
    const launch = (cmd, args) => {
        let child;
        try {
            child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
        } catch {
            return;
        }
        child.on('error', () => {}); // 候補が存在しない場合は無視して次を試す
        child.unref();
    };

    if (process.platform === 'darwin') {
        launch('open', ['-na', 'Google Chrome', '--args', ...CHROME_LAUNCH_ARGS]);
    } else if (process.platform === 'win32') {
        launch('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', CHROME_LAUNCH_ARGS);
        launch('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', CHROME_LAUNCH_ARGS);
    } else {
        for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium-browser', 'chromium']) {
            launch(bin, CHROME_LAUNCH_ARGS);
        }
    }
}

async function waitForCdp(timeoutMs = 15000, intervalMs = 500) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            await httpJson('/json/version');
            return true;
        } catch {
            if (Date.now() >= deadline) return false;
            await sleep(intervalMs);
        }
    }
}

function requireSupportedNode() {
    const major = Number(process.versions.node.split('.')[0]);
    if (major < 22 || typeof fetch !== 'function' || typeof WebSocket !== 'function') {
        console.error(JSON.stringify({
            error: 'NODE_VERSION_UNSUPPORTED',
            message: `Node.js 22以降が必要です(現在: ${process.version})。https://nodejs.org からアップデートしてください。`
        }));
        process.exit(1);
    }
}

// ローカルのカレンダー日付をYYYY-MM-DDに整形する。toISOString()はUTCに変換するため、
// UTC+の地域(日本等)では深夜〜早朝の実行や月末日の計算で日付が1日ずれる(実機で確認済み)。
function formatLocalDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function computeWindow(month) {
    if (month) {
        const [y, m] = month.split('-').map(Number);
        const start = `${month}-01`;
        const end = formatLocalDate(new Date(y, m, 0));
        return { start, end };
    }
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return { start: formatLocalDate(d), end: null };
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function httpJson(path, method = 'GET') {
    const res = await fetch(`${CDP_HTTP}${path}`, { method });
    if (!res.ok) throw new Error(`CDP_HTTP_ERROR ${method} ${path}: ${res.status}`);
    const text = await res.text();
    try { return JSON.parse(text); } catch { return text; }
}

class CDPSession {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 0;
        this.pending = new Map();
        this.eventWaiters = new Map();
        this.ws.addEventListener('message', (ev) => this.#onMessage(ev));
    }

    #onMessage(ev) {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
            return;
        }
        if (msg.method && this.eventWaiters.has(msg.method)) {
            const waiters = this.eventWaiters.get(msg.method);
            const waiter = waiters.shift();
            if (waiter) waiter.resolve(msg.params);
        }
    }

    open() {
        return new Promise((resolve, reject) => {
            this.ws.addEventListener('open', () => resolve(), { once: true });
            this.ws.addEventListener('error', () => reject(new Error('WS_CONNECTION_FAILED')), { once: true });
        });
    }

    send(method, params = {}) {
        const id = ++this.nextId;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    waitForEvent(method, timeoutMs = 20000) {
        return new Promise((resolve, reject) => {
            const waiters = this.eventWaiters.get(method) || [];
            const timer = setTimeout(() => reject(new Error(`TIMEOUT: ${method}`)), timeoutMs);
            waiters.push({ resolve: (v) => { clearTimeout(timer); resolve(v); } });
            this.eventWaiters.set(method, waiters);
        });
    }

    async evaluate(expression) {
        const result = await this.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        }
        return result.result.value;
    }

    async navigate(url) {
        await this.send('Page.enable');
        const loaded = this.waitForEvent('Page.loadEventFired');
        await this.send('Page.navigate', { url });
        await loaded;
        // Amazonの注文履歴/コンテンツ一覧はSPAで、loadEventFired後も非同期に
        // コンテンツを描画するため、DOM安定までの猶予を置く(実機確認済み)。
        await sleep(1500);
    }

    close() {
        try { this.ws.close(); } catch {}
    }
}

async function openNewTab() {
    // 既存のタブを奪わず、新規タブを開く(ユーザーが見ているページに影響しない)。
    return httpJson('/json/new?about:blank', 'PUT');
}

// --- 紙書籍の注文履歴抽出 ---
// ※ セレクタはAmazon.co.jpの現行マークアップに基づくベストエフォートであり、
//   画面構成の変更に追従できない場合は要調整。
const EXTRACT_PAPER_JS = `(() => {
  const items = [];
  const cards = document.querySelectorAll('.order-card, .js-order-card');
  for (const card of cards) {
    const text = card.innerText || '';
    const dateMatch = text.match(/(\\d{4})年(\\d{1,2})月(\\d{1,2})日/);
    const orderDate = dateMatch
      ? \`\${dateMatch[1]}-\${dateMatch[2].padStart(2, '0')}-\${dateMatch[3].padStart(2, '0')}\`
      : null;
    const links = card.querySelectorAll('a[href*="/dp/"], a[href*="/gp/product/"]');
    for (const a of links) {
      const title = a.textContent && a.textContent.trim();
      const asinMatch = a.href.match(/\\/(?:dp|gp\\/product)\\/([A-Z0-9]{10})/);
      if (title && asinMatch) {
        const asin = asinMatch[1];
        if (/^\\d{9}[\\dX]$/.test(asin)) {
          items.push({ orderDate, rawTitle: title, asin, type: 'paper', author: null });
        }
      }
    }
  }
  const nextLink = document.querySelector('ul.a-pagination li.a-last:not(.a-disabled) a');
  return { items, nextHref: nextLink ? nextLink.href : null };
})()`;

async function extractPaperOrders(session, windowStart) {
    const all = [];
    let pageCount = 0;
    for (; pageCount < MAX_PAGES; pageCount++) {
        const { items, nextHref } = await session.evaluate(EXTRACT_PAPER_JS);
        all.push(...items);
        const oldest = items.length ? items[items.length - 1].orderDate : null;
        if (oldest && oldest < windowStart) break;
        if (!nextHref) break;
        await session.navigate(nextHref);
    }
    // breakせずループを使い切った場合、期間境界に到達する前にページ上限(MAX_PAGES)に
    // 達している。この場合、結果は不完全(切り捨て)である可能性がある。
    const truncated = pageCount >= MAX_PAGES;
    return { items: all, truncated };
}

// --- Kindle本の抽出 ---
// コンテンツ一覧は行をまとめるコンテナ要素(content-item-*)を持たず、
// 各フィールドが content-title-{ASIN} / content-author-{ASIN} /
// content-acquired-date-{ASIN} という個別のID要素としてASIN単位で存在する。
// 一覧は無限スクロールではなく、#page-RIGHT_PAGE をクリックして次ページへ
// 進む番号付きページネーション(実機確認済み)。
const EXTRACT_KINDLE_JS = `(() => {
  const items = [];
  const titleEls = document.querySelectorAll('[id^="content-title-"]');
  for (const titleEl of titleEls) {
    const asin = titleEl.id.replace('content-title-', '');
    if (!/^[A-Z0-9]{10}$/.test(asin)) continue;
    const authorEl = document.getElementById('content-author-' + asin);
    const dateEl = document.getElementById('content-acquired-date-' + asin);
    const rawTitle = titleEl.textContent && titleEl.textContent.trim();
    const author = (authorEl && authorEl.textContent && authorEl.textContent.trim()) || null;
    const dateText = (dateEl && dateEl.textContent) || '';
    const dateMatch = dateText.match(/(\\d{4})年(\\d{1,2})月(\\d{1,2})日/);
    const orderDate = dateMatch
      ? \`\${dateMatch[1]}-\${dateMatch[2].padStart(2, '0')}-\${dateMatch[3].padStart(2, '0')}\`
      : null;
    // 日付欄のラベルが「レンタル日:」か「取得日:」かでKindle Unlimited(読み放題)
    // によるレンタルか、通常の購入/無料取得かを判別できる(実機確認済み)。
    const isRental = dateText.includes('レンタル日');
    if (rawTitle) {
      items.push({ orderDate, rawTitle, asin, type: 'kindle', author, isRental });
    }
  }
  const nextPage = document.getElementById('page-RIGHT_PAGE');
  return { items, hasNext: !!nextPage };
})()`;

const CLICK_NEXT_KINDLE_PAGE_JS = `(() => {
  const next = document.getElementById('page-RIGHT_PAGE');
  if (next) next.click();
  return !!next;
})()`;

// ページ内容を読み取り、以下のいずれかに該当するまでポーリングする(上限付き):
// (a) 空ではない、前回とは異なる内容に変わった → 次ページの内容として確定
// (b) タイムアウトまで変化が無かった場合:
//     - 非空・前回と同じ内容・かつ `hasNext: false`(次へのリンクが無い)
//       → クリックが効かない最終ページとして確定(通常の終了)
//     - それ以外(空のまま、または `hasNext: true` なのに変化しない)
//       → 読み込みが解消されなかったとして `uncertain: true` を返す。
//       `hasNext: true` は「次のページが存在する」というページ自身の主張であり、
//       それにもかかわらず内容が変わらないのは、最終ページに達したのではなく
//       クリックが効いていない/読み込みが異常に遅いことを示す。
// クリック直後、SPAがコンテンツを更新するまで時間がかかったり、一瞬コンテンツと
// ページネーション要素を両方取り壊してから再描画することがあるため、「前回と同じ
// (または空の)内容がまだ残っているだけ」の状態を、変化や最終ページと誤認しない
// ようにタイムアウトまで待つ。
async function readKindlePage(session, prevAsinSetKey, { intervalMs = 300, timeoutMs = 10000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = { items: [], hasNext: false, asinSetKey: '' };
    for (;;) {
        const { items, hasNext } = await session.evaluate(EXTRACT_KINDLE_JS);
        const asinSetKey = items.map(it => it.asin).sort().join(',');
        last = { items, hasNext, asinSetKey };
        if (items.length > 0 && asinSetKey !== prevAsinSetKey) {
            return { ...last, uncertain: false };
        }
        if (Date.now() >= deadline) {
            const looksLikeGenuineEnd = last.items.length > 0 && !last.hasNext;
            return { ...last, uncertain: !looksLikeGenuineEnd };
        }
        await sleep(intervalMs);
    }
}

async function extractKindleOrders(session, windowStart) {
    const seen = new Map();
    let prevAsinSetKey = null;
    let i = 0;
    let uncertainTermination = false;
    for (; i < MAX_KINDLE_PAGES; i++) {
        const { items, hasNext, asinSetKey, uncertain } = await readKindlePage(session, prevAsinSetKey);
        if (uncertain) {
            // 読み込み中の空状態が解消されないまま終了した。本来存在するコンテンツを
            // 取りこぼしている可能性があるため、不完全な結果として扱う。
            uncertainTermination = true;
            break;
        }
        if (asinSetKey === prevAsinSetKey) break; // クリックしても内容が変わらない = 最終ページ
        prevAsinSetKey = asinSetKey;
        for (const item of items) seen.set(`${item.asin}-${item.orderDate}`, item);
        const oldest = items[items.length - 1].orderDate;
        if (oldest && oldest < windowStart) break;
        if (!hasNext) break;
        await session.evaluate(CLICK_NEXT_KINDLE_PAGE_JS);
    }
    // breakせずループを使い切った場合、期間境界に到達する前にページ上限(MAX_KINDLE_PAGES)
    // に達している。この場合も結果は不完全(切り捨て)である可能性がある。
    const truncated = i >= MAX_KINDLE_PAGES || uncertainTermination;
    return { items: Array.from(seen.values()), truncated };
}

async function main() {
    requireSupportedNode();
    const { start: windowStart, end: windowEnd } = computeWindow(targetMonth);

    let targetId = null;
    let session = null;
    let exitCode = 0;

    try {
        let tabInfo;
        try {
            tabInfo = await openNewTab();
        } catch {
            // 未起動なら同じプロファイルで自動起動を試み、接続可能になるまで待つ。
            // 初回でプロファイルが未ログインの場合でも、起動自体は資格情報を
            // 扱わない操作なのでここで試みてよい(ログインは後段のNOT_LOGGED_INで検出)。
            tryLaunchChrome();
            const launched = await waitForCdp();
            if (!launched) {
                throw Object.assign(
                    new Error(`Chrome (${CDP_HTTP}) の自動起動にも接続にも失敗しました。--remote-debugging-port=9222 付きで手動起動してください。`),
                    { code: 'CDP_CONNECTION_FAILED' }
                );
            }
            try {
                tabInfo = await openNewTab();
            } catch {
                throw Object.assign(
                    new Error(`Chrome (${CDP_HTTP}) は起動しましたが新規タブを開けませんでした。`),
                    { code: 'CDP_CONNECTION_FAILED' }
                );
            }
        }
        targetId = tabInfo.id;
        session = new CDPSession(tabInfo.webSocketDebuggerUrl);
        await session.open();

        await session.navigate('https://www.amazon.co.jp/gp/your-account/order-history');
        const currentUrl = await session.evaluate('location.href');
        if (currentUrl.includes('/ap/signin')) {
            throw Object.assign(new Error('Amazonへのログインが必要です。'), { code: 'NOT_LOGGED_IN' });
        }
        const paperResult = await extractPaperOrders(session, windowStart);

        await session.navigate('https://www.amazon.co.jp/hz/mycd/digital-console/contentlist/booksAll/dateDsc/');
        const kindleResult = await extractKindleOrders(session, windowStart);

        if (paperResult.truncated || kindleResult.truncated) {
            console.error(JSON.stringify({
                warning: 'RESULT_MAY_BE_INCOMPLETE',
                message: `ページ取得の上限(紙:${MAX_PAGES}ページ、Kindle:${MAX_KINDLE_PAGES}ページ)に達したため、指定期間の全件を取得できていない可能性があります。`
            }));
        }

        const merged = [...paperResult.items, ...kindleResult.items];
        const unique = Array.from(new Map(merged.map(item => [`${item.asin}-${item.orderDate}`, item])).values());
        const output = unique.filter(item => {
            if (!item.orderDate) return false;
            if (item.orderDate < windowStart) return false;
            if (windowEnd && item.orderDate > windowEnd) return false;
            return true;
        });

        console.log(JSON.stringify(output, null, 2));
    } catch (err) {
        console.error(JSON.stringify({ error: err.code || 'EXTRACTION_FAILED', message: err.message }));
        exitCode = 1;
    } finally {
        // 接続失敗・抽出失敗のいずれでも、開いたタブとWebSocketは必ず後始末する。
        if (session) session.close();
        if (targetId) {
            try { await httpJson(`/json/close/${targetId}`, 'PUT'); } catch {}
        }
    }
    process.exit(exitCode);
}

main();
