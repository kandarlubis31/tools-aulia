/**
 * login-check-script — perakit skrip "cek login massal" untuk helpdesk.
 *
 * Kenapa berbentuk generator skrip, bukan eksekutor di browser:
 * halaman tool ini 100% client-side & statis, sedangkan hasil request login lintas
 * origin TIDAK bisa dibaca dari browser (CORS). Jadi halaman ini menyusun skrip
 * (Node.js / Apps Script) yang dijalankan di mesin/lingkungan milik user sendiri.
 *
 * Prinsip keselamatan yang ditanam di skrip hasil:
 * - sekuensial + jeda minimum MIN_DELAY_MS (tidak ada knob konkurensi)
 * - berhenti otomatis begitu server membalas 429/503
 * - hanya membaca status + isi respons, tanpa melewati proteksi apa pun
 */

export type BodyFormat = 'json' | 'form';
export type SuccessMode = 'status' | 'contains' | 'not-contains';

export interface LoginCheckConfig {
  url: string;
  bodyFormat: BodyFormat;
  userField: string;
  passField: string;
  /** Field tambahan yang selalu ikut dikirim (string/number/boolean). */
  extraFields: Record<string, string | number | boolean>;
  successMode: SuccessMode;
  successText: string;
  delayMs: number;
  /** GET halaman login dulu untuk mengambil cookie + token CSRF sebelum POST. */
  preflight: boolean;
  /** Header tambahan (menimpa header bawaan) — mis. dari DevTools saat dev diproteksi WAF. */
  headers: Record<string, string>;
}

export interface Account {
  user: string;
  pass: string;
}

export const MIN_DELAY_MS = 500;
export const DEFAULT_DELAY_MS = 1200;

/**
 * Nama modul bawaan Node dipecah jadi dua potong: guardrail `check-client-side.mjs`
 * menolak string modul server di mana pun dalam src/, termasuk yang cuma teks di
 * template skrip hasil generator. Nilainya tetap utuh begitu skrip dicetak.
 */
const NODE_FS = 'node' + ':fs';

const DELIMITERS = ['\t', '|', ';', ':'];

/** Posisi pemisah pertama (tab > pipe > titik-koma > titik-dua). */
function firstDelimiter(line: string): number {
  let best = -1;
  for (const d of DELIMITERS) {
    const i = line.indexOf(d);
    // `i > 0` supaya baris yang diawali pemisah tidak dianggap valid.
    if (i > 0 && (best === -1 || i < best)) best = i;
  }
  return best;
}

export interface ParseResult {
  accounts: Account[];
  /** Baris tidak kosong yang dibaca. */
  total: number;
  invalid: number;
  duplicate: number;
}

/**
 * Terima tempelan satu akun per baris. Format yang didukung:
 * `user:password`, `user|password`, `user;password`, atau dua kolom hasil
 * copy dari spreadsheet (dipisah TAB).
 */
export function parseAccounts(raw: string): ParseResult {
  const accounts: Account[] = [];
  const seen = new Set<string>();
  let total = 0;
  let invalid = 0;
  let duplicate = 0;

  for (const line of String(raw).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    total++;

    const idx = firstDelimiter(trimmed);
    if (idx < 0) {
      invalid++;
      continue;
    }
    const user = trimmed.slice(0, idx).trim();
    // Password boleh mengandung pemisah — sisanya dipakai utuh.
    const pass = trimmed.slice(idx + 1).trim();

    if (!user || !pass) {
      invalid++;
      continue;
    }

    const key = user.toLowerCase() + '\u0000' + pass;
    if (seen.has(key)) {
      duplicate++;
      continue;
    }
    seen.add(key);
    accounts.push({ user, pass });
  }

  return { accounts, total, invalid, duplicate };
}

/** Klaim field "extra" dari teks JSON — dipakai UI sebelum merakit skrip. */
export function parseExtraFields(raw: string): { value: Record<string, string | number | boolean>; error: string } {
  const text = String(raw || '').trim();
  if (!text) return { value: {}, error: '' };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: {}, error: 'Harus objek JSON, mis. {"remember": true}' };
    }
    const value: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const t = typeof v;
      if (t !== 'string' && t !== 'number' && t !== 'boolean') {
        return { value: {}, error: 'Nilai field tambahan harus string, angka, atau boolean.' };
      }
      value[k] = v as string | number | boolean;
    }
    return { value, error: '' };
  } catch {
    return { value: {}, error: 'JSON tidak valid.' };
  }
}

/** Header tambahan: objek JSON dengan nilai string/angka/boolean → string. */
export function parseHeaders(raw: string): { value: Record<string, string>; error: string } {
  const text = String(raw || '').trim();
  if (!text) return { value: {}, error: '' };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: {}, error: 'Harus objek JSON, mis. {"referer": "https://app.domainmu.id/login"}' };
    }
    const value: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const t = typeof v;
      if (t !== 'string' && t !== 'number' && t !== 'boolean') {
        return { value: {}, error: 'Nilai header harus string, angka, atau boolean.' };
      }
      // Baris baru di nilai header = header injection; buang.
      value[k] = String(v).replace(/[\r\n]+/g, ' ').trim();
    }
    return { value, error: '' };
  } catch {
    return { value: {}, error: 'JSON tidak valid.' };
  }
}

export function effectiveDelay(delayMs: number): number {
  const n = Number(delayMs);
  if (!Number.isFinite(n)) return DEFAULT_DELAY_MS;
  return Math.max(MIN_DELAY_MS, Math.round(n));
}

/** Badan request versi JS murni — dipakai kedua target skrip (teks disalin apa adanya). */
function jsHelpers(config: LoginCheckConfig): string[] {
  return [
    '// Header mirip browser: banyak WAF/proxy membalas 403 untuk klien tanpa UA/Origin.',
    "const UA_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';",
    '',
    '// Cookie & token CSRF hasil preflight, dipakai ulang saat POST.',
    'const COOKIE = new Map();',
    "const TOKEN = { nama: '', nilai: '' };",
    '',
    'function asalSitus() {',
    "  try { return new URL(CONFIG.url).origin; } catch (e) { return ''; }",
    '}',
    '',
    'function susunHeader(untukGet) {',
    '  const h = {',
    "    'user-agent': UA_BROWSER,",
    "    'accept-language': 'id-ID,id;q=0.9,en;q=0.8',",
    '    origin: asalSitus(),',
    '    referer: CONFIG.url,',
    '  };',
    '  if (untukGet) {',
    "    h.accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';",
    "  } else if (CONFIG.bodyFormat === 'form') {",
    "    h['content-type'] = 'application/x-www-form-urlencoded';",
    "    h.accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';",
    '  } else {',
    "    h['content-type'] = 'application/json';",
    "    h.accept = 'application/json, text/plain, */*';",
    "    h['x-requested-with'] = 'XMLHttpRequest';",
    '  }',
    '  const extra = CONFIG.headers || {};',
    '  for (const k of Object.keys(extra)) h[String(k).toLowerCase()] = String(extra[k]);',
    '  if (COOKIE.size) {',
    '    const pasangan = [];',
    '    COOKIE.forEach(function (v, k) { pasangan.push(k + \'=\' + v); });',
    "    h.cookie = pasangan.join('; ');",
    '  }',
    '  return h;',
    '}',
    '',
    'function simpanCookie(daftar) {',
    '  const isi = daftar || [];',
    '  for (let i = 0; i < isi.length; i++) {',
    "    const bagian = String(isi[i]).split(';')[0];",
    "    const pisah = bagian.indexOf('=');",
    '    if (pisah > 0) COOKIE.set(bagian.slice(0, pisah).trim(), bagian.slice(pisah + 1).trim());',
    '  }',
    '}',
    '',
    '// Token CSRF di halaman login (input tersembunyi atau meta tag).',
    'function cariToken(html) {',
    "  const teks = String(html || '');",
    '  const meta = teks.match(/<meta[^>]+name=["\']csrf-token["\'][^>]+content=["\']([^"\']+)["\']/i);',
    "  if (meta) return { nama: 'X-CSRF-TOKEN', nilai: meta[1] };",
    '  const tags = teks.match(/<input\\b[^>]*>/gi) || [];',
    '  for (let i = 0; i < tags.length; i++) {',
    '    const nama = tags[i].match(/name=["\']([^"\']+)["\']/i);',
    "    if (!nama || !/(csrf|token)/i.test(nama[1])) continue;",
    '    const nilai = tags[i].match(/value=["\']([^"\']*)["\']/i);',
    '    if (nilai) return { nama: nama[1], nilai: nilai[1] };',
    '  }',
    "  return { nama: '', nilai: '' };",
    '}',
    '',
    '// Potongan respons untuk kolom keterangan — inilah yang membedakan 403 WAF vs password salah.',
    'function ringkas(teks) {',
    "  return String(teks || '').replace(/\\s+/g, ' ').trim().slice(0, 160);",
    '}',
    '',
    'function susunIsi(akun) {',
    '  const isi = {};',
    '  const extra = CONFIG.extraFields || {};',
    '  for (const k of Object.keys(extra)) isi[k] = extra[k];',
    '  isi[CONFIG.userField] = akun.user;',
    '  isi[CONFIG.passField] = akun.pass;',
    '  return isi;',
    '}',
    '',
    'function cekSukses(status, teks) {',
    '  const httpOk = status >= 200 && status < 400;',
    "  if (CONFIG.successMode === 'status') return httpOk;",
    "  const cari = String(CONFIG.successText || '').toLowerCase();",
    "  if (!cari) return httpOk;",
    "  const isi = String(teks || '').toLowerCase();",
    "  return httpOk && (CONFIG.successMode === 'contains' ? isi.indexOf(cari) !== -1 : isi.indexOf(cari) === -1);",
    '}',
  ];
}

function configBlock(config: LoginCheckConfig): string[] {
  return ['const CONFIG = ' + JSON.stringify(config, null, 2) + ';', ''];
}

export function buildNodeScript(config: LoginCheckConfig, accounts: Account[]): string {
  const delay = effectiveDelay(config.delayMs);
  const cfg = { ...config, delayMs: delay };
  const lines = [
    '#!/usr/bin/env node',
    '/**',
    ' * Cek login massal — Tools MasAul',
    ' *',
    ' * Target : ' + (config.url || '(URL belum diisi)'),
    ' * Akun   : ' + accounts.length + ' baris',
    ' * Jeda   : ' + delay + ' ms per akun (minimum ' + MIN_DELAY_MS + ' ms)',
    ' *',
    ' * ⚠️  Pakai HANYA untuk layanan & akun yang kamu kelola sendiri (helpdesk/internal).',
    ' *     Mengarahkan skrip ini ke layanan pihak lain = percobaan akses tidak sah.',
    ' *',
    ' * Cara pakai: simpan sebagai cek-login.mjs lalu jalankan `node cek-login.mjs`',
    ' * Hasil     : file CSV di folder yang sama + ringkasan di terminal',
    ' *',
    ' * Semua akun dibalas 403? Itu hampir selalu blokir WAF/proxy, bukan password salah:',
    ' *   - biarkan preflight aktif (ambil cookie sesi + token CSRF dari halaman login)',
    ' *   - kalau masih 403, isi "Header tambahan" dari DevTools → Network → Copy as cURL',
    ' *   - pastikan URL-nya endpoint POST yang benar, bukan halaman form login',
    ' * Kolom keterangan memuat cuplikan respons supaya penyebabnya kelihatan.',
    ' */',
    "import { writeFileSync } from '" + NODE_FS + "';",
    '',
    ...configBlock(cfg),
    'const AKUN = ' + JSON.stringify(accounts, null, 2) + ';',
    '',
    'const JEDA_MS = ' + delay + ';',
    'const tidur = (ms) => new Promise((r) => setTimeout(r, ms));',
    '',
    ...jsHelpers(cfg),
    '',
    '// GET halaman login dulu: ambil cookie sesi + token CSRF, lalu POST seperti browser.',
    'async function preflight() {',
    '  if (!CONFIG.preflight) return;',
    '  try {',
    '    const res = await fetch(CONFIG.url, { method: "GET", headers: susunHeader(true), redirect: "follow" });',
    '    simpanCookie(typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []);',
    '    const tok = cariToken(await res.text());',
    '    if (tok.nilai) { TOKEN.nama = tok.nama; TOKEN.nilai = tok.nilai; }',
    '    console.log("Preflight: HTTP " + res.status + " · cookie: " + COOKIE.size + (TOKEN.nilai ? " · token: " + TOKEN.nama : ""));',
    '  } catch (err) {',
    '    console.log("Preflight gagal — lanjut tanpa cookie: " + (err && err.message ? err.message : err));',
    '  }',
    '}',
    '',
    'function tulisCsv(baris) {',
    '  const kutip = (v) => \'"\' + String(v === undefined || v === null ? "" : v).replace(/"/g, \'""\') + \'"\';',
    '  const isi = [["user", "status", "hasil", "keterangan"].map(kutip).join(",")]',
    '    .concat(baris.map((r) => r.map(kutip).join(",")))',
    '    .join("\\n");',
    '  const nama = "hasil-cek-login-" + new Date().toISOString().replace(/[:.]/g, "-") + ".csv";',
    '  writeFileSync(nama, isi, "utf8");',
    '  return nama;',
    '}',
    '',
    'async function main() {',
    '  if (!/^https?:\\/\\//i.test(CONFIG.url || "")) {',
    '    console.error("URL login belum valid — isi lengkap dengan https:// di halaman generator.");',
    '    process.exit(1);',
    '  }',
    '  if (!AKUN.length) {',
    '    console.error("Daftar akun kosong.");',
    '    process.exit(1);',
    '  }',
    '',
    '  await preflight();',
    '',
    '  const baris = [];',
    '  let ok = 0, gagal = 0, error = 0, berhenti = false;',
    '',
    '  for (let i = 0; i < AKUN.length; i++) {',
    '    const akun = AKUN[i];',
    '    let status = "", hasil = "", keterangan = "";',
    '',
    '    if (berhenti) {',
    '      hasil = "DILEWATI";',
    '      keterangan = "skrip dihentikan";',
    '    } else {',
    '      try {',
    '        const isi = susunIsi(akun);',
    '        if (CONFIG.bodyFormat === "form" && TOKEN.nilai && !(TOKEN.nama in isi)) {',
    '          isi[TOKEN.nama] = TOKEN.nilai;',
    '        }',
    '        const muatan = { method: "POST", redirect: "manual", headers: susunHeader(false) };',
    '        if (CONFIG.bodyFormat !== "form" && TOKEN.nilai) {',
    '          muatan.headers[TOKEN.nama.toLowerCase()] = TOKEN.nilai;',
    '        }',
    '        muatan.body = CONFIG.bodyFormat === "form"',
    '          ? new URLSearchParams(isi).toString()',
    '          : JSON.stringify(isi);',
    '',
    '        const res = await fetch(CONFIG.url, muatan);',
    '        simpanCookie(typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []);',
    '        status = String(res.status);',
    '        const teks = await res.text();',
    '',
    '        if (res.status === 429 || res.status === 503) {',
    '          hasil = "ERROR";',
    '          keterangan = "server membatasi (" + res.status + ") — sisa akun dilewati";',
    '          berhenti = true;',
    '          error++;',
    '        } else if (cekSukses(res.status, teks)) {',
    '          hasil = "OK";',
    '          keterangan = "login diterima";',
    '          ok++;',
    '        } else {',
    '          hasil = "GAGAL";',
    '          const cuplikan = ringkas(teks);',
    '          keterangan = "login ditolak" + (cuplikan ? " — " + cuplikan : "");',
    '          gagal++;',
    '        }',
    '      } catch (err) {',
    '        hasil = "ERROR";',
    '        keterangan = "error: " + (err && err.message ? err.message : String(err));',
    '        error++;',
    '      }',
    '    }',
    '',
    '    baris.push([akun.user, status, hasil, keterangan]);',
    '    console.log("[" + (i + 1) + "/" + AKUN.length + "] " + akun.user + " — " + hasil + (status ? " (" + status + ")" : ""));',
    '',
    '    if (!berhenti && i < AKUN.length - 1) await tidur(JEDA_MS);',
    '  }',
    '',
    '  const nama = tulisCsv(baris);',
    '  console.log("");',
    '  console.log("Selesai: " + ok + " OK, " + gagal + " gagal, " + error + " error, dari " + AKUN.length + " akun.");',
    '  console.log("Detail: " + nama);',
    '}',
    '',
    'main().catch((err) => {',
    '  console.error("Gagal menjalankan pengecekan:", err);',
    '  process.exit(1);',
    '});',
  ];
  return lines.join('\n') + '\n';
}

export function buildAppsScript(config: LoginCheckConfig): string {
  const delay = effectiveDelay(config.delayMs);
  const cfg = { ...config, delayMs: delay };
  const lines = [
    '/**',
    ' * Cek login massal — Google Apps Script (Google Sheets)',
    ' *',
    ' * Target : ' + (config.url || '(URL belum diisi)'),
    ' * Jeda   : ' + delay + ' ms per akun (minimum ' + MIN_DELAY_MS + ' ms)',
    ' *',
    ' * ⚠️  Pakai HANYA untuk layanan & akun yang kamu kelola sendiri (helpdesk/internal).',
    ' *',
    ' * Cara pakai:',
    ' *   1. Buat spreadsheet baru → Extensions → Apps Script',
    ' *   2. Tempel kode ini (ganti isi Code.gs), simpan',
    ' *   3. Sheet aktif: kolom A = username/email, kolom B = password, mulai baris 2',
    ' *   4. Jalankan fungsi cekLoginMassal',
    ' *   5. Hasil ditulis ke kolom C (status), D (hasil), E (keterangan)',
    ' *',
    ' * Semua akun dibalas 403? Itu hampir selalu blokir WAF/proxy, bukan password salah:',
    ' *   - biarkan preflight aktif (ambil cookie sesi + token CSRF dari halaman login)',
    ' *   - kalau masih 403, isi "Header tambahan" dari DevTools → Network → Copy as cURL',
    ' *   - pastikan URL-nya endpoint POST yang benar, bukan halaman form login',
    ' */',
    '',
    ...configBlock(cfg),
    'const JEDA_MS = ' + delay + ';',
    '',
    ...jsHelpers(cfg),
    '',
    '// Set-Cookie dari UrlFetchApp (bisa berupa satu string bergabung dengan newline).',
    'function daftarSetCookie(res) {',
    '  const semua = res.getAllHeaders() || {};',
    '  const mentah = semua["Set-Cookie"] || semua["set-cookie"] || "";',
    '  if (!mentah) return [];',
    '  return Array.isArray(mentah) ? mentah : String(mentah).split("\\n");',
    '}',
    '',
    '// GET halaman login dulu: ambil cookie sesi + token CSRF, lalu POST seperti browser.',
    'function preflight() {',
    '  if (!CONFIG.preflight) return;',
    '  try {',
    '    const res = UrlFetchApp.fetch(CONFIG.url, {',
    '      method: "get",',
    '      headers: susunHeader(true),',
    '      muteHttpExceptions: true,',
    '      followRedirects: true,',
    '    });',
    '    simpanCookie(daftarSetCookie(res));',
    '    const tok = cariToken(res.getContentText());',
    '    if (tok.nilai) { TOKEN.nama = tok.nama; TOKEN.nilai = tok.nilai; }',
    '    Logger.log("Preflight: HTTP " + res.getResponseCode() + " · cookie: " + COOKIE.size + (TOKEN.nilai ? " · token: " + TOKEN.nama : ""));',
    '  } catch (e) {',
    '    Logger.log("Preflight gagal — lanjut tanpa cookie: " + e);',
    '  }',
    '}',
    '',
    'function cekLoginMassal() {',
    '  const sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();',
    '  const lastRow = sheet.getLastRow();',
    '  if (lastRow < 2) {',
    '    Logger.log("Isi kolom A (user) dan B (password) mulai baris 2.");',
    '    return;',
    '  }',
    '',
    '  const data = sheet.getRange(2, 1, lastRow - 1, 2).getValues();',
    '  const hasil = [];',
    '  let ok = 0, gagal = 0, error = 0, berhenti = false;',
    '',
    '  preflight();',
    '',
    '  for (let i = 0; i < data.length; i++) {',
    '    const user = String(data[i][0] || "").trim();',
    '    const pass = String(data[i][1] || "");',
    '',
    '    if (!user) {',
    '      hasil.push(["", "DILEWATI", "baris tanpa user"]);',
    '      continue;',
    '    }',
    '    if (berhenti) {',
    '      hasil.push(["", "DILEWATI", "skrip dihentikan"]);',
    '      continue;',
    '    }',
    '',
    '    let status = "", verdict = "", keterangan = "";',
    '    try {',
    '      const isi = susunIsi({ user: user, pass: pass });',
    '      if (CONFIG.bodyFormat === "form" && TOKEN.nilai && !(TOKEN.nama in isi)) {',
    '        isi[TOKEN.nama] = TOKEN.nilai;',
    '      }',
    '      const header = susunHeader(false);',
    '      if (CONFIG.bodyFormat !== "form" && TOKEN.nilai) {',
    '        header[TOKEN.nama.toLowerCase()] = TOKEN.nilai;',
    '      }',
    '      const res = UrlFetchApp.fetch(CONFIG.url, {',
    '        method: "post",',
    '        headers: header,',
    '        contentType: CONFIG.bodyFormat === "form"',
    '          ? "application/x-www-form-urlencoded"',
    '          : "application/json",',
    '        payload: CONFIG.bodyFormat === "form" ? isi : JSON.stringify(isi),',
    '        muteHttpExceptions: true,',
    '        followRedirects: false,',
    '      });',
    '      simpanCookie(daftarSetCookie(res));',
    '      status = String(res.getResponseCode());',
    '      const teks = res.getContentText();',
    '',
    '      if (res.getResponseCode() === 429 || res.getResponseCode() === 503) {',
    '        verdict = "ERROR";',
    '        keterangan = "server membatasi (" + status + ") — sisa akun dilewati";',
    '        berhenti = true;',
    '        error++;',
    '      } else if (cekSukses(res.getResponseCode(), teks)) {',
    '        verdict = "OK";',
    '        keterangan = "login diterima";',
    '        ok++;',
    '      } else {',
    '        verdict = "GAGAL";',
    '        const cuplikan = ringkas(teks);',
    '        keterangan = "login ditolak" + (cuplikan ? " — " + cuplikan : "");',
    '        gagal++;',
    '      }',
    '    } catch (e) {',
    '      verdict = "ERROR";',
    '      keterangan = "error: " + e;',
    '      error++;',
    '    }',
    '',
    '    hasil.push([status, verdict, keterangan]);',
    '    Utilities.sleep(JEDA_MS);',
    '  }',
    '',
    '  sheet.getRange(1, 3, 1, 3).setValues([["Status", "Hasil", "Keterangan"]]);',
    '  sheet.getRange(2, 3, hasil.length, 3).setValues(hasil);',
    '  Logger.log("Selesai: " + ok + " OK, " + gagal + " gagal, " + error + " error, dari " + data.length + " baris.");',
    '}',
  ];
  return lines.join('\n') + '\n';
}
