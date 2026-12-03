/**
 * シフト作成アプリ（お店ごとにデータを保存する版）
 *
 * 使い方：Googleスプレッドシートの「拡張機能 → Apps Script」にこのファイルを貼り付け、
 * 「デプロイ → 新しいデプロイ → ウェブアプリ」で公開します（手順は README.md）。
 *
 * - 画面（HTML）は GitHub から最新版を読み込みます。アプリを直すと自動で全店舗に反映されます。
 * - 各店舗のデータは、このスプレッドシートの「stores」シートに保存されます。
 * - パスコードはそのまま保存せず、暗号化（ハッシュ化）して保存します。
 */

// ★ここにあなた専用の管理者パスコードを入れてください（6文字以上）。例：const ADMIN_PASS = 'neko2025';
const ADMIN_PASS = '';

// 画面の読み込み元（GitHub）。空にすると、このプロジェクト内の「index」HTMLファイルを使います。
const APP_URL = 'https://raw.githubusercontent.com/itoseito/streamlit-example/claude/keen-cerf-yhzj0d/shift-app/index.html';

const SHEET_NAME = 'stores';
const CHUNK = 45000; // 1セル（上限5万文字）に入れる文字数
const DATA_COL = 5;   // データを入れ始める列（E列）

function doGet() {
  return HtmlService.createHtmlOutput(appHtml_())
    .setTitle('シフト作成')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

function appHtml_() {
  if (APP_URL) {
    const cache = CacheService.getScriptCache();
    const hit = cache.get('html');
    if (hit) return hit;
    try {
      const res = UrlFetchApp.fetch(APP_URL, { muteHttpExceptions: true });
      if (res.getResponseCode() === 200) {
        const html = res.getContentText('UTF-8');
        try { cache.put('html', html, 300); } catch (e) { /* 大きすぎる時はキャッシュしない */ }
        PropertiesService.getScriptProperties().setProperty('lastHtmlOk', new Date().toISOString());
        return html;
      }
    } catch (e) { /* 取れない時は下の予備を使う */ }
  }
  return HtmlService.createHtmlOutputFromFile('index').getContent();
}

/* ---------- 保存まわり ---------- */

function sheet_() {
  let ss = SpreadsheetApp.getActive();
  if (!ss) { // スプレッドシートなしで作った時は、保存用のスプレッドシートを自動で作る
    const p = PropertiesService.getScriptProperties();
    const sid = p.getProperty('sheetId');
    if (sid) ss = SpreadsheetApp.openById(sid);
    else { ss = SpreadsheetApp.create('シフト作成データ（消さないでください）'); p.setProperty('sheetId', ss.getId()); }
  }
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.getRange(1, 1, 1, DATA_COL).setValues([['店舗ID', 'パスコード（暗号化）', '版', '更新日時', 'データ →']]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@');
  }
  return sh;
}

function salt_() {
  const p = PropertiesService.getScriptProperties();
  let s = p.getProperty('salt');
  if (!s) { s = Utilities.getUuid(); p.setProperty('salt', s); }
  return s;
}

function hash_(id, pass) {
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt_() + '|' + id + '|' + pass, Utilities.Charset.UTF_8);
  return Utilities.base64Encode(raw);
}

function norm_(id) { return String(id || '').trim().toLowerCase(); }
function validId_(id) { return /^[a-z0-9_-]{2,30}$/.test(id); }

function findRow_(sh, id) {
  const n = sh.getLastRow();
  if (n < 2) return 0;
  const ids = sh.getRange(2, 1, n - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]).toLowerCase() === id) return i + 2;
  return 0;
}

function readData_(sh, row) {
  const lc = sh.getLastColumn();
  if (lc < DATA_COL) return '';
  return sh.getRange(row, DATA_COL, 1, lc - DATA_COL + 1).getValues()[0]
    .map(String).filter(function (c) { return c.length > 0; })
    .map(function (c) { return c.slice(1); }) // 先頭の目印「x」を外す
    .join('');
}

function writeData_(sh, row, json) {
  const parts = [];
  for (let i = 0; i < json.length; i += CHUNK) parts.push('x' + json.slice(i, i + CHUNK)); // 「x」を付けて数式・数字に化けないようにする
  const lc = Math.max(sh.getLastColumn(), DATA_COL);
  const old = lc - DATA_COL + 1;
  if (old > parts.length) sh.getRange(row, DATA_COL + parts.length, 1, old - parts.length).clearContent();
  if (parts.length) {
    const r = sh.getRange(row, DATA_COL, 1, parts.length);
    r.setNumberFormat('@');
    r.setValues([parts]);
  }
}

/** 店舗を開く（create=true なら新しく作る） */
function loadStore(id, pass, create) {
  id = norm_(id); pass = String(pass || '');
  if (!validId_(id)) return { err: 'id' };
  if (pass.length < 4) return { err: 'pw' };
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sh = sheet_();
    const row = findRow_(sh, id);
    if (!row) {
      if (!create) return { err: 'notfound' };
      const r = sh.getLastRow() + 1;
      sh.getRange(r, 1, 1, 4).setValues([[id, hash_(id, pass), 0, new Date()]]);
      return { ok: true, rev: 0, data: null, created: true };
    }
    const v = sh.getRange(row, 1, 1, 3).getValues()[0];
    if (!passOk_(id, pass, v[1])) { Utilities.sleep(1000); return { err: 'pass' }; }
    return { ok: true, rev: Number(v[2]) || 0, data: readData_(sh, row) || null };
  } finally {
    lock.releaseLock();
  }
}

/** 店舗のデータを保存する。rev が違う時は他の端末が先に保存している */
function saveStore(id, pass, json, rev) {
  id = norm_(id); pass = String(pass || '');
  if (typeof json !== 'string' || json.length > 2000000) return { err: 'size' };
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sh = sheet_();
    const row = findRow_(sh, id);
    if (!row) return { err: 'notfound' };
    const v = sh.getRange(row, 1, 1, 3).getValues()[0];
    if (!passOk_(id, pass, v[1])) { Utilities.sleep(1000); return { err: 'pass' }; }
    const cur = Number(v[2]) || 0;
    if (Number(rev) !== cur) return { err: 'conflict', rev: cur };
    writeData_(sh, row, json);
    sh.getRange(row, 3, 1, 2).setValues([[cur + 1, new Date()]]);
    return { ok: true, rev: cur + 1 };
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 管理者（全店舗を見られる人） ---------- */

function adminOk_(ap) {
  ap = String(ap || '');
  const p = PropertiesService.getScriptProperties();
  // アプリで管理者パスコードを変えた後は、上の ADMIN_PASS は使わない
  if (ADMIN_PASS && ADMIN_PASS.length >= 6 && !p.getProperty('adminFromApp') && ap === ADMIN_PASS) return true;
  const h = p.getProperty('adminHash');
  return !!h && h === hash_('__admin__', ap);
}
// 店舗のパスコード、または管理者パスコードならOK
function passOk_(id, pass, stored) { return stored === hash_(id, pass) || adminOk_(pass); }

/** 管理者：全店舗の一覧 */
function adminList(ap) {
  if (!adminOk_(ap)) { Utilities.sleep(1000); return { err: 'pass' }; }
  const sh = sheet_();
  const n = sh.getLastRow();
  if (n < 2) return { ok: true, stores: [] };
  const rows = sh.getRange(2, 1, n - 1, 4).getValues().filter(function (r) { return r[0]; });
  return { ok: true, stores: rows.map(function (r) { return { id: String(r[0]), updated: r[3] ? new Date(r[3]).toISOString() : '' }; }) };
}

/** 管理者：店舗を作る、またはパスコードを変える */
function adminSetStore(ap, id, pass) {
  if (!adminOk_(ap)) { Utilities.sleep(1000); return { err: 'pass' }; }
  id = norm_(id); pass = String(pass || '');
  if (!validId_(id)) return { err: 'id' };
  if (pass.length < 4) return { err: 'pw' };
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sh = sheet_();
    const row = findRow_(sh, id);
    if (row) { sh.getRange(row, 2).setValue(hash_(id, pass)); return { ok: true, created: false }; }
    sh.getRange(sh.getLastRow() + 1, 1, 1, 4).setValues([[id, hash_(id, pass), 0, new Date()]]);
    return { ok: true, created: true };
  } finally {
    lock.releaseLock();
  }
}

/** 管理者：店舗を削除する（行ごと消す） */
function adminDeleteStore(ap, id) {
  if (!adminOk_(ap)) { Utilities.sleep(1000); return { err: 'pass' }; }
  id = norm_(id);
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sh = sheet_();
    const row = findRow_(sh, id);
    if (!row) return { err: 'notfound' };
    sh.deleteRow(row);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/** 店長：自分のお店のパスコードを変える（今のパスコードが必要） */
function changePass(id, pass, newPass) {
  id = norm_(id); pass = String(pass || ''); newPass = String(newPass || '');
  if (!validId_(id)) return { err: 'id' };
  if (newPass.length < 4) return { err: 'pw' };
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sh = sheet_();
    const row = findRow_(sh, id);
    if (!row) return { err: 'notfound' };
    const v = sh.getRange(row, 1, 1, 2).getValues()[0];
    if (!passOk_(id, pass, v[1])) { Utilities.sleep(1000); return { err: 'pass' }; }
    sh.getRange(row, 2).setValue(hash_(id, newPass));
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/** 管理者：管理者パスコードを変える */
function adminChangePass(ap, newAp) {
  if (!adminOk_(ap)) { Utilities.sleep(1000); return { err: 'pass' }; }
  newAp = String(newAp || '');
  if (newAp.length < 6) return { err: 'pw' };
  const p = PropertiesService.getScriptProperties();
  p.setProperty('adminHash', hash_('__admin__', newAp));
  p.setProperty('adminFromApp', '1');
  return { ok: true };
}

/** スプレッドシートを開いた時に「シフト管理」メニューを出す */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('シフト管理')
    .addItem('管理者パスコードを決める', 'setAdminPasscode')
    .addItem('店舗のパスコードを変える', 'resetPasscode')
    .addToUi();
}

/** 管理者パスコードを決める（スプレッドシートのメニューから） */
function setAdminPasscode() {
  const ui = SpreadsheetApp.getUi();
  const pass = ui.prompt('管理者パスコード（6文字以上）。これを入れると全店舗を見られます').getResponseText();
  if (pass.length < 6) { ui.alert('6文字以上にしてください'); return; }
  PropertiesService.getScriptProperties().setProperty('adminHash', hash_('__admin__', pass));
  PropertiesService.getScriptProperties().setProperty('adminFromApp', '1');
  ui.alert('管理者パスコードを決めました');
}

/** （管理用）店舗のパスコードを変える：スプレッドシートの「シフト管理」メニューから使います */
function resetPasscode() {
  const ui = SpreadsheetApp.getUi();
  const id = norm_(ui.prompt('パスコードを変える店舗ID').getResponseText());
  const pass = ui.prompt('新しいパスコード（4文字以上）').getResponseText();
  if (!validId_(id) || pass.length < 4) { ui.alert('IDかパスコードの形が正しくありません'); return; }
  const sh = sheet_();
  const row = findRow_(sh, id);
  if (!row) { ui.alert('その店舗IDはありません'); return; }
  sh.getRange(row, 2).setValue(hash_(id, pass));
  ui.alert(id + ' のパスコードを変えました');
}
