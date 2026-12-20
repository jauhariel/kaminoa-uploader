import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stat } from 'node:fs/promises';
import { Elysia } from 'elysia';
import ejs from 'ejs';
import {
  ensureDirs,
  cleanupTemp,
  handleDirectUpload,
  initChunkUpload,
  saveChunk,
  completeChunkUpload,
  abortChunkUpload,
  isMedia,
  isUploadExpired,
  removeUpload,
  parseDuration,
  durationLabel,
  DURATION_OPTIONS,
  DEFAULT_DURATION,
  UploadError,
  MAX_FILE_SIZE,
} from './lib/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS_DIR = path.join(__dirname, 'views');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const TEMP_DIR = path.join(UPLOADS_DIR, 'temp');

// Port khas untuk Kaminoa: 5264 = "KAMI" pada keypad telepon (K=5, A=2, M=6, I=4).
const PORT = Number(process.env.PORT) || 5264;
const HOST = process.env.HOST || '0.0.0.0';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

const app = new Elysia();

// ---- Helper ----

async function renderView(name, data) {
  return ejs.renderFile(path.join(VIEWS_DIR, `${name}.ejs`), data, {
    cache: IS_PRODUCTION,
  });
}

function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// Susun base URL absolut dari request (menghormati reverse proxy seperti Dokploy/Traefik).
function baseUrl(request) {
  const url = new URL(request.url);
  const forwardedProto = request.headers.get('x-forwarded-proto');
  const forwardedHost = request.headers.get('x-forwarded-host');
  const proto =
    (forwardedProto ? forwardedProto.split(',')[0].trim() : '') ||
    url.protocol.replace(/:$/, '') ||
    'http';
  const host =
    (forwardedHost ? forwardedHost.split(',')[0].trim() : '') ||
    request.headers.get('host') ||
    url.host;
  return `${proto}://${host}`;
}

// Cari File pertama di body multipart. Form web memakai field `fileToUpload`,
// API memakai `file` — keduanya diterima (kompatibel dengan perilaku lama).
function findFile(value) {
  if (!value || typeof value !== 'object') return null;
  if (
    typeof value.arrayBuffer === 'function' &&
    typeof value.size === 'number' &&
    'name' in value
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFile(item);
      if (found) return found;
    }
    return null;
  }
  for (const item of Object.values(value)) {
    const found = findFile(item);
    if (found) return found;
  }
  return null;
}

// ---- Halaman error & handler error global ----
// onError harus didaftarkan SEBELUM route agar ikut terpasang pada route tersebut.

const ERRORS = {
  400: { emoji: '😕', title: 'Permintaan Tidak Valid', desc: 'Permintaan yang dikirim tidak dapat diproses. Periksa kembali data Anda.' },
  403: { emoji: '🔒', title: 'Akses Ditolak', desc: 'Kamu tidak punya izin untuk membuka direktori ini. Isinya bersifat privat.' },
  404: { emoji: '🧭', title: 'Halaman Tidak Ditemukan', desc: 'Halaman yang kamu cari tidak ada atau mungkin sudah dipindahkan.' },
  413: { emoji: '📦', title: 'File Terlalu Besar', desc: 'Ukuran file melebihi batas maksimal 100MB. Silakan pilih file yang lebih kecil.' },
  500: { emoji: '⚙️', title: 'Kesalahan Server', desc: 'Terjadi kesalahan di sisi server. Coba lagi beberapa saat lagi.' },
};

async function renderError(code) {
  const c = ERRORS[code] ? code : 404;
  return htmlResponse(await renderView('error', { code: c, ...ERRORS[c] }), c);
}

app.onError(async ({ code, error, request }) => {
  const { pathname } = new URL(request.url);
  const isApi =
    pathname === '/api' || pathname === '/api.php' || pathname.startsWith('/api/');

  if (code === 'NOT_FOUND') {
    if (isApi) return jsonResponse({ success: false, error: 'Endpoint tidak ditemukan.' }, 404);
    return renderError(404);
  }

  let status = 500;
  let message = 'Terjadi kesalahan di sisi server.';

  if (error instanceof UploadError) {
    status = error.status;
    message = error.message;
  } else if (code === 'PARSE') {
    status = 400;
    message = 'Format permintaan tidak valid.';
  } else if (
    error &&
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status <= 599
  ) {
    status = error.status;
    message = error.message || message;
  } else {
    console.error(`[error] ${request.method} ${pathname}:`, error);
  }

  if (isApi) {
    return jsonResponse(
      {
        success: false,
        error:
          status === 413 ? 'Ukuran file terlalu besar. Maksimal 100MB.' : message,
      },
      status
    );
  }
  return renderError(status);
});

// ---- Halaman web ----

function renderIndexPage(message = null, selectedDuration = DEFAULT_DURATION) {
  return renderView('index', {
    message,
    durations: DURATION_OPTIONS,
    defaultDuration: DEFAULT_DURATION,
    selectedDuration,
  });
}

app.get('/', async () => {
  return htmlResponse(await renderIndexPage());
});

// Upload lewat form web — balas HTML berisi blok .message (dipakai AJAX & non-AJAX).
app.post('/', async ({ body }) => {
  let selectedDuration = DEFAULT_DURATION;
  try {
    selectedDuration = parseDuration(body && body.duration);
  } catch {
    // Durasi tidak valid → select tetap di default; pesan error diisi di bawah.
  }

  let message;
  try {
    const result = await handleDirectUpload(findFile(body), body && body.duration);
    const downloadAttr = isMedia(result.ext) ? '' : 'download';
    message = {
      type: 'success',
      html:
        `<strong>Berhasil!</strong> File ${result.name} telah diunggah.` +
        ` <br><small style='color:#e53e3e;'>(File ini akan dihapus otomatis dalam ${durationLabel(result.expiresIn)})</small><br>` +
        `<a href='/${result.relative}' target='_blank' ${downloadAttr} class='btn-link'>Buka / Download File</a>` +
        " <button type='button' class='btn-copy'>Salin Link</button>",
    };
    selectedDuration = result.expiresIn;
  } catch (err) {
    if (!(err instanceof UploadError)) console.error('Upload error:', err);
    const text =
      err instanceof UploadError ? err.message : 'Terjadi kesalahan saat mengunggah file Anda.';
    message = { type: 'error', html: `<strong>Gagal!</strong> ${text}` };
  }
  return htmlResponse(await renderIndexPage(message, selectedDuration));
});

// ---- API JSON ----

function uploadSuccessPayload(result, request) {
  return {
    success: true,
    message: 'File berhasil diunggah.',
    filename: result.name,
    url: `${baseUrl(request)}/${result.relative}`,
    type: 'temporary',
    expires_in: result.expiresIn,
  };
}

function uploadErrorResponse(err, fallback) {
  const status = err instanceof UploadError ? err.status : 500;
  const text = err instanceof UploadError ? err.message : fallback;
  if (!(err instanceof UploadError)) console.error('Upload error:', err);
  return jsonResponse({ success: false, error: text }, status);
}

async function apiUpload({ body, request }) {
  try {
    const result = await handleDirectUpload(findFile(body), body && body.duration);
    return jsonResponse(uploadSuccessPayload(result, request));
  } catch (err) {
    return uploadErrorResponse(err, 'Terjadi kesalahan saat menyimpan file di server.');
  }
}

app.post('/api', apiUpload);
app.post('/api.php', apiUpload); // kompatibilitas dengan dokumentasi lama

// Metode selain POST ke endpoint API → 405 (sesuai dokumentasi).
function apiMethodNotAllowed() {
  return jsonResponse(
    { success: false, error: 'Metode tidak diizinkan. Gunakan POST.' },
    405
  );
}
app.get('/api', apiMethodNotAllowed);
app.get('/api.php', apiMethodNotAllowed);

// ---- API unggahan bertahap (chunked) untuk file besar ----

// 1) Mulai sesi: { filename, size } → { uploadId, chunkSize, totalChunks, maxFileSize }
app.post('/api/chunk/init', async ({ body }) => {
  try {
    const session = await initChunkUpload(body);
    return jsonResponse({ success: true, ...session });
  } catch (err) {
    return uploadErrorResponse(err, 'Terjadi kesalahan saat memulai unggahan.');
  }
});

// 2) Kirim tiap chunk sebagai binary mentah (Content-Type: application/octet-stream).
app.put('/api/chunk/:uploadId/:index', async ({ params, body }) => {
  try {
    const result = await saveChunk(params.uploadId, params.index, body);
    return jsonResponse({ success: true, ...result });
  } catch (err) {
    return uploadErrorResponse(err, 'Terjadi kesalahan saat menyimpan chunk.');
  }
});

// 3) Selesaikan: gabungkan chunk → file final.
app.post('/api/chunk/:uploadId/complete', async ({ params, request }) => {
  try {
    const result = await completeChunkUpload(params.uploadId);
    return jsonResponse(uploadSuccessPayload(result, request));
  } catch (err) {
    return uploadErrorResponse(err, 'Terjadi kesalahan saat menggabungkan file.');
  }
});

// Batalkan sesi (opsional, mis. saat unggahan gagal di tengah jalan).
app.delete('/api/chunk/:uploadId', async ({ params }) => {
  try {
    await abortChunkUpload(params.uploadId);
    return jsonResponse({ success: true, message: 'Unggahan dibatalkan.' });
  } catch (err) {
    return uploadErrorResponse(err, 'Terjadi kesalahan saat membatalkan unggahan.');
  }
});

// ---- File hasil unggahan: /uploads/temp/<nama> ----

// Parse header Range sederhana (single range). Mengembalikan null untuk header
// yang tidak dikenali (dilayani sebagai respons penuh), 'invalid' untuk 416.
function parseRangeHeader(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return null;

  let start;
  let end;
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? size - 1 : Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'invalid';
  }
  if (start < 0 || start >= size || start > end) return 'invalid';
  if (end >= size) end = size - 1;
  return { start, end };
}

async function serveUpload({ params, request }) {
  const rel = params['*'];
  if (!rel) return renderError(404);

  // Hanya izinkan akses ke uploads/temp/ — folder chunks/ (sesi berjalan) tetap privat.
  let resolved;
  try {
    resolved = path.resolve(UPLOADS_DIR, rel);
  } catch {
    return renderError(404);
  }
  if (!resolved.startsWith(TEMP_DIR + path.sep)) return renderError(404);

  let info;
  try {
    info = await stat(resolved);
  } catch {
    return renderError(404);
  }
  if (!info.isFile()) return renderError(404);

  const name = path.basename(resolved);

  if (await isUploadExpired(name)) {
    await removeUpload(name);
    return renderError(404);
  }

  const ext = path.extname(name).slice(1).toLowerCase();
  const media = isMedia(ext);
  const file = Bun.file(resolved);

  // File media (gambar/video) boleh tampil inline di browser; selain itu paksa
  // download dengan tipe generik. Ini mencegah HTML/SVG di-render di origin kita
  // (phishing/XSS) dan memastikan file seperti .html benar-benar ter-download.
  const headers = new Headers({
    'Content-Type': media ? file.type || 'application/octet-stream' : 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  });
  if (!media) {
    headers.set('Content-Disposition', `attachment; filename="${name}"`);
  }

  let status = 200;
  let start = 0;
  let end = info.size - 1;

  const rangeHeader = request.headers.get('range');
  if (rangeHeader && info.size > 0) {
    const range = parseRangeHeader(rangeHeader, info.size);
    if (range === 'invalid') {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${info.size}` },
      });
    }
    if (range) {
      start = range.start;
      end = range.end;
      status = 206;
      headers.set('Content-Range', `bytes ${start}-${end}/${info.size}`);
    }
  }

  headers.set('Content-Length', String(info.size === 0 ? 0 : end - start + 1));

  // Untuk HEAD, Bun otomatis mengosongkan body tapi tetap mempertahankan
  // Content-Length dari file (Response(null) justru direset ke 0).
  const body = status === 206 ? file.slice(start, end + 1) : file;
  return new Response(body, { status, headers });
}

app.get('/uploads/*', serveUpload);
app.head('/uploads/*', serveUpload);

// ---- Dokumentasi ----

async function docs({ request }) {
  return htmlResponse(await renderView('docs', { apiUrl: `${baseUrl(request)}/api` }));
}
app.get('/docs', docs);
app.get('/docs.php', docs);

// ---- SEO: robots.txt & sitemap.xml ----

app.get('/robots.txt', ({ request }) => {
  const body =
    'User-agent: *\n' +
    'Allow: /$\n' +
    'Allow: /docs\n' +
    // File unggahan bersifat privat & sementara — jangan di-index.
    'Disallow: /uploads/\n' +
    'Disallow: /api\n' +
    'Disallow: /error\n\n' +
    `Sitemap: ${baseUrl(request)}/sitemap.xml\n`;
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
});

app.get('/sitemap.xml', ({ request }) => {
  const base = baseUrl(request);
  const body =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    `  <url><loc>${base}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n` +
    `  <url><loc>${base}/docs</loc><changefreq>monthly</changefreq><priority>0.8</priority></url>\n` +
    '</urlset>\n';
  return new Response(body, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
});

// ---- Halaman error ----

app.get('/error', async ({ query }) => {
  const code = parseInt(query.code, 10) || 404;
  return renderError(code);
});

await ensureDirs();

// Bersihkan file sementara & sesi chunk kedaluwarsa secara berkala, walaupun
// tidak ada unggahan baru.
setInterval(() => {
  cleanupTemp().catch((err) => console.error('Cleanup error:', err));
}, 10 * 60 * 1000).unref?.();

app.listen(
  {
    hostname: HOST,
    port: PORT,
    idleTimeout: 120,
    // Cukup untuk file 100MB + overhead multipart pada unggahan langsung.
    maxRequestBodySize: MAX_FILE_SIZE + 1024 * 1024,
  },
  (server) => {
    console.log(`Kaminoa Uploader berjalan di http://${server.hostname || HOST}:${server.port}`);
  }
);
