# Kaminoa Uploader

Layanan unggah file sederhana. Pilih file, unggah, lalu dapatkan tautan untuk dibagikan.
Semua file bersifat sementara dan dihapus otomatis sesuai durasi yang dipilih (1 jam, 6 jam, 12 jam, atau 1 hari). Versi Bun + ElysiaJS.

## Menjalankan

```bash
bun install
bun start            # http://localhost:5264
bun run dev          # mode watch (auto-restart saat file berubah)
```

Variabel lingkungan opsional: `PORT` (default `5264`), `HOST` (default `0.0.0.0`).

## Rute

| Metode | Path | Keterangan |
| --- | --- | --- |
| `GET` | `/` | Halaman web + form upload |
| `POST` | `/` | Upload via form (balas HTML berisi pesan) |
| `POST` | `/api` | Upload via API (balas JSON, maks. 100MB) |
| `POST` | `/api/chunk/init` | Mulai sesi upload bertahap (JSON) |
| `PUT` | `/api/chunk/:uploadId/:index` | Kirim satu chunk (binary mentah) |
| `POST` | `/api/chunk/:uploadId/complete` | Gabungkan chunk jadi file final |
| `DELETE` | `/api/chunk/:uploadId` | Batalkan sesi chunk |
| `GET` | `/docs` | Dokumentasi API |
| `GET` | `/uploads/...` | Akses file hasil unggahan |

> `/api.php` dan `/docs.php` tetap dilayani sebagai alias agar kompatibel dengan versi PHP lama.

## API

`POST /api` dengan `Content-Type: multipart/form-data`:

- `file` — file yang diunggah (wajib, maks. 100MB)
- `duration` — durasi penyimpanan dalam detik (opsional): `3600` (1 jam, default), `21600` (6 jam), `43200` (12 jam), `86400` (1 hari)

Semua unggahan bersifat sementara dan dihapus otomatis sesuai durasi yang dipilih.

```bash
curl -X POST http://localhost:5264/api \
  -F "file=@/path/ke/file.jpg" \
  -F "duration=21600"
```

Respons sukses:

```json
{
  "success": true,
  "message": "File berhasil diunggah.",
  "filename": "a1b2c3d4.jpg",
  "url": "http://localhost:5264/uploads/temp/a1b2c3d4.jpg",
  "type": "temporary",
  "expires_in": 3600
}
```

`expires_in` mengikuti `duration` yang dipilih (mis. `21600` untuk 6 jam).

### Upload file besar (chunked)

File besar (hingga 100MB) dapat diunggah bertahap dalam chunk berukuran 5MB:

1. `POST /api/chunk/init` dengan JSON `{ "filename": "video.mp4", "size": 104857600, "duration": 21600 }` (`duration` opsional, default 3600) → dapatkan `uploadId`, `chunkSize`, `totalChunks`.
2. `PUT /api/chunk/:uploadId/:index` dengan header `Content-Type: application/octet-stream` dan isi chunk mentah (`index` mulai dari `0`).
3. `POST /api/chunk/:uploadId/complete` → file digabung dan respons sama seperti `POST /api`.
4. `DELETE /api/chunk/:uploadId` (opsional) untuk membatalkan sesi.

Halaman web otomatis memakai alur chunk untuk file di atas 10MB. Contoh lengkap ada di halaman `/docs`.

## Docker & Dokploy

`Dockerfile` sudah tersedia (multi-stage, `oven/bun:1.5.0-slim`, berjalan sebagai user non-root `bun`).

Build & jalankan lokal:

```bash
docker build -t kaminoa-uploader .
docker run -d --name kaminoa-uploader -p 5264:5264 \
  -v kaminoa-uploads:/app/uploads \
  kaminoa-uploader
```

Deploy di Dokploy:

1. Buat aplikasi baru dari repository ini dengan Build Type **Dockerfile**.
2. Arahkan port container ke `5264` (atau sesuaikan env `PORT`).
3. Tambahkan volume persisten dengan mount path `/app/uploads` (mis. named volume) agar file unggahan tidak hilang saat redeploy. Pastikan volume dapat ditulis oleh user `bun` (UID 1000).
4. Deploy. Healthcheck bawaan mengecek `GET /robots.txt` di port `PORT`.

## Catatan teknis

- Nama file diacak jadi 8 karakter heksadesimal, ekstensi asli dipertahankan.
- Batas ukuran 100MB diberlakukan di server maupun sisi klien. File > 10MB diunggah otomatis per chunk 5MB.
- Durasi penyimpanan bisa dipilih: 1 jam, 6 jam, 12 jam, atau 1 hari. Waktu kedaluwarsa tiap file disimpan di `uploads/meta/<nama>.json`.
- Chunk disimpan sementara di `uploads/chunks/<uploadId>/`, lalu digabung ke `uploads/temp/` setelah lengkap.
- File yang sudah kedaluwarsa tidak bisa diakses lagi (dicek saat diakses) dan dihapus oleh cleanup berkala (saat ada upload + setiap 10 menit). Sesi chunk tak selesai & file lama tanpa metadata dibersihkan setelah 1 jam.
- File non-media dipaksa download (`Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`).

## Struktur

```
server.js        — server Elysia, routing, handler error
lib/storage.js   — logika simpan file, chunk, penamaan acak, cleanup, validasi
views/           — template EJS (index, docs, error)
uploads/temp/    — file sementara (semua unggahan), dihapus otomatis sesuai durasi
uploads/meta/    — metadata waktu kedaluwarsa tiap file
uploads/chunks/  — sesi upload bertahap yang sedang berjalan
Dockerfile       — image produksi (Bun + ElysiaJS)
```
