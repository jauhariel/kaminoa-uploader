import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Batas ukuran file: maksimal 100MB per file.
export const MAX_FILE_SIZE = 100 * 1024 * 1024;

// Ukuran tiap bagian (chunk) untuk unggahan besar: 5MB → 100MB = 20 chunk.
export const CHUNK_SIZE = 5 * 1024 * 1024;

// File sementara & sesi chunk dihapus setelah lebih dari 1 jam.
export const TEMP_MAX_AGE_MS = 3600 * 1000;

const UPLOAD_DIR = path.join(ROOT_DIR, 'uploads');
const TEMP_DIR = path.join(UPLOAD_DIR, 'temp');
const CHUNK_DIR = path.join(UPLOAD_DIR, 'chunks');

const UPLOAD_ID_RE = /^[a-f0-9]{32}$/;

// Pastikan folder uploads/temp/ dan uploads/chunks/ ada saat server start.
export async function ensureDirs() {
  await mkdir(TEMP_DIR, { recursive: true });
  await mkdir(CHUNK_DIR, { recursive: true });
}

// Ekstensi asli dipertahankan, tapi dibatasi ke karakter aman saja
// (dipakai sebagai bagian dari nama file & URL).
function safeExt(originalName) {
  const base = path.basename(String(originalName || ''));
  const ext = path.extname(base).slice(1).toLowerCase();
  return /^[a-z0-9]{1,16}$/.test(ext) ? ext : '';
}

// Nama file dipendekkan jadi 8 karakter acak (cegah nama asli yang terlalu panjang),
// ekstensi asli tetap dipertahankan.
function randomFilename(ext) {
  const suffix = ext ? '.' + ext : '';
  return randomBytes(4).toString('hex') + suffix;
}

// Buat path file unik di dalam dir; diulang kalau kebetulan sudah ada.
async function uniqueTarget(dir, ext) {
  for (;;) {
    const name = randomFilename(ext);
    const target = path.join(dir, name);
    try {
      await stat(target);
      // File ada — coba nama lain.
    } catch {
      return { name, target };
    }
  }
}

// Hapus file sementara yang umurnya sudah lebih dari 1 jam, termasuk sesi chunk
// yang tidak pernah diselesaikan (unggahan gagal/ditinggalkan).
export async function cleanupTemp() {
  const now = Date.now();

  let entries = [];
  try {
    entries = await readdir(TEMP_DIR);
  } catch {
    // Folder belum ada — abaikan.
  }
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.startsWith('.')) return; // jangan sentuh .gitkeep
      const file = path.join(TEMP_DIR, entry);
      try {
        const info = await stat(file);
        if (info.isFile() && now - info.mtimeMs >= TEMP_MAX_AGE_MS) {
          await unlink(file);
        }
      } catch {
        // Abaikan file yang gagal di-stat/hapus (mis. sudah hilang).
      }
    })
  );

  let sessions = [];
  try {
    sessions = await readdir(CHUNK_DIR);
  } catch {
    // Folder belum ada — abaikan.
  }
  await Promise.all(
    sessions.map(async (entry) => {
      if (entry.startsWith('.')) return; // jangan sentuh .gitkeep
      const dir = path.join(CHUNK_DIR, entry);
      try {
        const info = await stat(dir);
        if (info.isDirectory() && now - info.mtimeMs >= TEMP_MAX_AGE_MS) {
          await rm(dir, { recursive: true, force: true });
        }
      } catch {
        // Abaikan folder yang gagal di-stat/hapus.
      }
    })
  );
}

// Pindahkan file staging (yang sudah ditulis ke disk) ke folder tujuan final
// dengan nama acak yang unik. Semua unggahan bersifat sementara: disimpan di
// uploads/temp/ dan dihapus otomatis setelah 1 jam.
async function finalize(stagedPath, originalName) {
  const ext = safeExt(originalName);
  const { name, target } = await uniqueTarget(TEMP_DIR, ext);
  await rename(stagedPath, target);
  const relative = `uploads/temp/${name}`;
  return { name, relative, ext };
}

// Error khusus agar route bisa memetakan ke kode status & pesan yang tepat.
export class UploadError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Proses file yang dikirim lewat multipart biasa (form web / POST /api).
// `file` adalah File/Blob dari FormData Elysia.
export async function handleDirectUpload(file) {
  await cleanupTemp();

  if (!file || typeof file.arrayBuffer !== 'function' || !file.name) {
    throw new UploadError('Tidak ada file yang dikirim.', 400);
  }

  if (file.size > MAX_FILE_SIZE) {
    throw new UploadError('Ukuran file terlalu besar. Maksimal 100MB.', 413);
  }

  const tmpPath = path.join(TEMP_DIR, randomBytes(8).toString('hex') + '.part');
  try {
    await Bun.write(tmpPath, file);
    return await finalize(tmpPath, file.name);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// ---- Unggahan bertahap (chunked) ----
// Sesi disimpan di disk (uploads/chunks/<uploadId>/) agar tidak bergantung pada
// memori proses. Klien memulai sesi, mengirim tiap chunk, lalu menyelesaikan.

function metaPath(uploadId) {
  return path.join(CHUNK_DIR, uploadId, 'meta.json');
}

function partPath(uploadId, index) {
  return path.join(CHUNK_DIR, uploadId, `part-${String(index).padStart(6, '0')}`);
}

async function readMeta(uploadId) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
    throw new UploadError('ID unggahan tidak valid.', 400);
  }
  let raw;
  try {
    raw = await readFile(metaPath(uploadId), 'utf8');
  } catch {
    throw new UploadError('Sesi unggahan tidak ditemukan atau sudah kedaluwarsa.', 404);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new UploadError('Sesi unggahan rusak atau tidak valid.', 400);
  }
}

// Mulai sesi unggahan bertahap. Mengembalikan uploadId, ukuran chunk, dan
// jumlah chunk yang harus dikirim.
export async function initChunkUpload(data) {
  await cleanupTemp();

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new UploadError('Data unggahan tidak valid.', 400);
  }

  const filename = typeof data.filename === 'string' ? data.filename : '';
  if (!filename.trim()) {
    throw new UploadError('Nama file wajib diisi.', 400);
  }

  const size = Number(data.size);
  if (!Number.isInteger(size) || size <= 0) {
    throw new UploadError('Ukuran file tidak valid.', 400);
  }
  if (size > MAX_FILE_SIZE) {
    throw new UploadError('Ukuran file terlalu besar. Maksimal 100MB.', 413);
  }

  const totalChunks = Math.ceil(size / CHUNK_SIZE);
  const uploadId = randomBytes(16).toString('hex');
  const dir = path.join(CHUNK_DIR, uploadId);
  const meta = {
    uploadId,
    ext: safeExt(filename),
    size,
    chunkSize: CHUNK_SIZE,
    totalChunks,
    createdAt: Date.now(),
  };

  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta));

  return {
    uploadId,
    chunkSize: CHUNK_SIZE,
    totalChunks,
    maxFileSize: MAX_FILE_SIZE,
  };
}

// Simpan satu chunk mentah (ArrayBuffer). Ukuran tiap chunk harus persis:
// CHUNK_SIZE untuk semua chunk kecuali chunk terakhir (sisa ukuran file).
export async function saveChunk(uploadId, index, data) {
  const meta = await readMeta(uploadId);

  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= meta.totalChunks) {
    throw new UploadError('Indeks chunk tidak valid.', 400);
  }

  let bytes;
  if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else if (ArrayBuffer.isView(data)) {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else {
    throw new UploadError(
      'Data chunk tidak valid. Kirim sebagai binary (Content-Type: application/octet-stream).',
      400
    );
  }

  if (bytes.byteLength > meta.chunkSize) {
    throw new UploadError('Ukuran chunk terlalu besar.', 413);
  }

  const expected =
    idx === meta.totalChunks - 1 ? meta.size - idx * meta.chunkSize : meta.chunkSize;
  if (bytes.byteLength !== expected) {
    throw new UploadError(`Ukuran chunk tidak sesuai (diharapkan ${expected} byte).`, 400);
  }

  const target = partPath(uploadId, idx);
  const tmp = target + '.tmp';
  await Bun.write(tmp, bytes);
  await rename(tmp, target);

  return { uploadId, index: idx, bytes: bytes.byteLength, totalChunks: meta.totalChunks };
}

// Gabungkan semua chunk menjadi satu file di uploads/temp/, lalu hapus sesi.
export async function completeChunkUpload(uploadId) {
  const meta = await readMeta(uploadId);
  const dir = path.join(CHUNK_DIR, uploadId);

  // Pastikan semua chunk ada dan ukurannya tepat sebelum digabung.
  const missing = [];
  for (let i = 0; i < meta.totalChunks; i++) {
    const expected =
      i === meta.totalChunks - 1 ? meta.size - i * meta.chunkSize : meta.chunkSize;
    try {
      const info = await stat(partPath(uploadId, i));
      if (!info.isFile() || info.size !== expected) missing.push(i);
    } catch {
      missing.push(i);
    }
  }
  if (missing.length > 0) {
    const preview = missing.slice(0, 10).join(', ') + (missing.length > 10 ? ', ...' : '');
    throw new UploadError(
      `Unggahan belum lengkap. Chunk yang belum diterima/valid: ${preview}.`,
      400
    );
  }

  const tmpPath = path.join(TEMP_DIR, randomBytes(8).toString('hex') + '.part');
  let handle = null;
  try {
    handle = await open(tmpPath, 'w');
    let written = 0;
    for (let i = 0; i < meta.totalChunks; i++) {
      const chunk = new Uint8Array(await Bun.file(partPath(uploadId, i)).arrayBuffer());
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(
          chunk,
          offset,
          chunk.byteLength - offset
        );
        if (bytesWritten === 0) throw new Error('Gagal menulis file hasil penggabungan.');
        offset += bytesWritten;
      }
      written += chunk.byteLength;
    }
    await handle.close();
    handle = null;

    if (written !== meta.size) {
      throw new UploadError('Ukuran total file tidak sesuai dengan yang dideklarasikan.', 400);
    }

    const result = await finalize(tmpPath, meta.ext ? `file.${meta.ext}` : 'file');
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    return result;
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// Batalkan sesi unggahan bertahap dan hapus semua chunk-nya.
export async function abortChunkUpload(uploadId) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
    throw new UploadError('ID unggahan tidak valid.', 400);
  }
  await rm(path.join(CHUNK_DIR, uploadId), { recursive: true, force: true });
}

// Jenis file media yang bisa langsung dibuka di browser (tanpa atribut download).
const MEDIA_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'mp4', 'webm', 'ogg']);
export function isMedia(ext) {
  return MEDIA_EXT.has(ext);
}
