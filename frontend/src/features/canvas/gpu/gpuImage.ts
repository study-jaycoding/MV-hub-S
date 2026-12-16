import { subscribeAccountContext } from "../../../lib/accountScope";

// Retain compressed thumbnails across boards and atlas tiers. 64 MiB holds 2000
// thumbnails averaging <= 32 KiB; decoded pixels remain under the atlas budgets.
export const GPU_BLOB_CACHE_BYTES = 64 * 1024 * 1024;
const blobCache = new Map<string, { promise: Promise<Blob | null>; bytes: number }>();
const missingUntil = new Map<string, number>();
let blobBytes = 0;
subscribeAccountContext(() => {
  blobCache.clear();
  missingUntil.clear();
  blobBytes = 0;
});

export function blobOf(src: string): Promise<Blob | null> {
  const retryAt = missingUntil.get(src);
  if (retryAt !== undefined) {
    if (performance.now() < retryAt) return Promise.resolve(null);
    missingUntil.delete(src);
  }
  const hit = blobCache.get(src);
  if (hit) {
    blobCache.delete(src);
    blobCache.set(src, hit); // 최근에 쓴 것을 뒤로(오래된 것부터 버린다)
    return hit.promise;
  }
  // 공유 요청 하나에 본문 수신까지 한 기한을 둔다. 취소를 무시하는 응답도 대기열을 붙잡지 않는다.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(null); }, 30_000);
  });
  let missing = false;
  const load = async () => {
    const res = await fetch(src, { signal: controller.signal });
    missing = res.status === 404 && !controller.signal.aborted;
    return res.ok && !controller.signal.aborted ? res.blob() : null;
  };
  const p = Promise.race([load(), timeout]).catch(() => null).finally(() => clearTimeout(timer));
  const entry = { promise: p, bytes: 0 };
  blobCache.set(src, entry);
  void p.then((b) => {
    if (blobCache.get(src) !== entry) return;
    // 계정·연결 전환이나 시간 초과 뒤의 늦은 응답은 새 요청을 막지 않는다.
    if (missing) {
      missingUntil.set(src, performance.now() + 1000);
      if (missingUntil.size > 512) missingUntil.delete(missingUntil.keys().next().value!);
    }
    // Charge metadata too, so zero-byte responses and long URLs cannot grow without bound.
    const bytes = b ? b.size + src.length * 2 + 256 : 0;
    if (!b || bytes > GPU_BLOB_CACHE_BYTES) { blobCache.delete(src); return; }
    entry.bytes = bytes; blobBytes += bytes;
    for (const [key, old] of blobCache) {
      if (blobBytes <= GPU_BLOB_CACHE_BYTES) break;
      if (!old.bytes) continue; // pending fetches share their promise until settlement
      blobCache.delete(key); blobBytes -= old.bytes;
    }
  });
  return p;
}

/** 그림 파일 머리 → 보이는 크기(PNG·GIF·JPEG·WebP). JPEG 의 EXIF 회전(5~8)은 가로세로를 바꾼다 — createImageBitmap 이 회전한 그림을 내기 때문.
 *  모르는 형식·잘린 머리면 null. */
export function imageSizeOf(b: Uint8Array): { w: number; h: number } | null {
  const u16 = (i: number, le = false) => (le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
  const u32 = (i: number, le = false) => (le ? (u16(i, true) | (u16(i + 2, true) << 16)) >>> 0 : ((u16(i) << 16) | u16(i + 2)) >>> 0);
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (b.length >= 24 && b[0] === 0x89 && ascii(1, 3) === "PNG") return { w: u32(16), h: u32(20) };
  if (b.length >= 10 && ascii(0, 4) === "GIF8") return { w: u16(6, true), h: u16(8, true) };
  if (b.length >= 26 && ascii(0, 2) === "BM") return { w: Math.abs(u32(18, true) | 0), h: Math.abs(u32(22, true) | 0) };
  if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4);
    if (kind === "VP8 ") return { w: u16(26, true) & 0x3fff, h: u16(28, true) & 0x3fff };
    if (kind === "VP8L") return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    if (kind === "VP8X") return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let turned = false;
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; } // 채움 바이트
      const len = u16(i + 2);
      if (m === 0xe1 && ascii(i + 4, 6) === "Exif\0\0") {
        // EXIF 방향(0x0112) — TIFF 머리의 바이트 순서·IFD0 항목에서 찾는다
        const t = i + 10, le = ascii(t, 2) === "II";
        const ifd = t + u32(t + 4, le);
        const n = ifd + 2 <= b.length ? u16(ifd, le) : 0;
        for (let k = 0; k < n && ifd + 2 + k * 12 + 10 <= b.length; k++) {
          const e = ifd + 2 + k * 12;
          if (u16(e, le) === 0x0112) turned = u16(e + 8, le) >= 5;
        }
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const h = u16(i + 5), w = u16(i + 7);
        return turned ? { w: h, h: w } : { w, h };
      }
      i += 2 + len;
    }
  }
  return null;
}

const JPEG_FULL_SCAN_MAX = 64 * 1024 * 1024;
/** 원본 크기를 디코드 없이 알 수 없는 그림 — GPU 판이 예산 안에서 그릴 수 없다(그 카드가 있는 동안 DOM 판에 둔다, 계약 mode '그릴 수 없는 카드') */
export const UNDRAWABLE = "undrawable" as const;

/** 이미지 주소 → maxW×maxH 상자 안에 비율을 지켜 맞춘 비트맵(아틀라스가 예약한 크기를 넘으면 그 굽기가 실패한다). 받지 못하면 null(빗금 자리 —
 *  DOM 판도 깨진 그림), 원본 크기를 디코드 없이 알 수 없으면 UNDRAWABLE. */
export async function decodeImage(src: string, maxW: number, maxH: number, onSize?: (size: { w: number; h: number }) => void): Promise<ImageBitmap | null | typeof UNDRAWABLE> {
  try {
    const blob = await blobOf(src);
    if (!blob) return null;
    const W = Math.max(1, Math.floor(maxW)), H = Math.max(1, Math.floor(maxH));
    if (blob.type === "image/svg+xml") {
      // SVG 는 createImageBitmap(blob) 이 못 읽는다(크롬) — 그림 요소로 읽어 크기를 안 뒤 상자까지 맞춘다(생성 중·빈 생성 카드의 로고).
      //  shortcut: 그림 요소가 SVG 를 원본 크기로 그려 둘 수 있다 — 지금 쓰는 SVG 는 앱 로고뿐이라 작다, 큰 SVG 레퍼런스가 생기면 width·height 속성을 먼저 읽을 것
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        const nw = img.naturalWidth || W, nh = img.naturalHeight || H;
        onSize?.({ w: nw, h: nh });
        const k = Math.min(W / nw, H / nh);
        return await createImageBitmap(img, { resizeWidth: Math.max(1, Math.floor(nw * k)), resizeHeight: Math.max(1, Math.floor(nh * k)), resizeQuality: "high" });
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    // 파일 머리에서 원본 크기(회전 반영)를 먼저 읽어 처음 디코드부터 두 변을 상자 안으로 — 폭만 주거나 원본을 먼저 디코드하면 긴 그림은 상자를 넘는
    //  비트맵이 예산 밖에서 생겼다(2048×16384 = 128MiB, Codex 리뷰 2~4차). 크게 늘리지는 않는다(그릴 때 늘린다).
    let size = imageSizeOf(new Uint8Array(await blob.slice(0, 1024 * 1024).arrayBuffer()));
    if (!size && blob.size > 1024 * 1024 && blob.size <= JPEG_FULL_SCAN_MAX && blob.type !== "image/png")
      size = imageSizeOf(new Uint8Array(await blob.arrayBuffer())); // 메타데이터가 길어 크기 정보가 1MiB 뒤에 있는 JPEG — 압축된 파일만 읽는다(디코드 아님)
    // 크기를 모르면 디코드하지 않는다 — 원본 디코드는 예산 밖 메모리를 썼다(Codex 리뷰 4차). 빗금으로 그리면 정보가 빠진 채 보기 모드에
    //  들어가므로(리뷰 6차) '그릴 수 없음'으로 돌려 그 카드가 있는 동안 DOM 판에 둔다. GPU 판이 읽는 주소는 대개 서버 JPEG 썸네일이라 드물다.
    if (!size || !(size.w > 0) || !(size.h > 0)) return UNDRAWABLE;
    onSize?.(size);
    const k = Math.min(1, W / size.w, H / size.h);
    return await createImageBitmap(blob, { resizeWidth: Math.max(1, Math.floor(size.w * k)), resizeHeight: Math.max(1, Math.floor(size.h * k)), resizeQuality: "high" });
  } catch {
    return null;
  }
}

export const makeCanvas = (w: number, h: number): HTMLCanvasElement | OffscreenCanvas => {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
};

