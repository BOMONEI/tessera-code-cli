/**
 * Media the model can be shown: images, audio and video, carried as base64 data with a media type.
 *
 * The OpenAI-compatible wire format the SDK builds from this: images become `image_url`, video becomes
 * `video_url`, audio becomes `input_audio` (wav/mp3 only — anything else is rejected by the provider SDK,
 * so only those extensions are offered), PDFs stay on the document/read path.
 */

/** Attachment file extensions → media type. Audio is wav/mp3 for the `input_audio` part; video rides `video_url`. */
export const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mp3',
  '.mpeg': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

export type MediaKind = 'image' | 'audio' | 'video';

/** The kind of a media type ("audio/mp3" → "audio"); undefined for anything else (pdf, text, …). */
export function mediaKind(mediaType: string): MediaKind | undefined {
  const top = mediaType.split('/')[0];
  return top === 'image' || top === 'audio' || top === 'video' ? top : undefined;
}

/** Plural used in user-facing messages ("image" → "images"; "audio" stays uncountable). */
export function mediaKindPlural(kind: MediaKind): string {
  return kind === 'image' ? 'images' : kind === 'video' ? 'videos' : 'audio';
}

/** Media type from the file signature (more reliable than the extension). */
export function sniffMediaType(buf: Buffer): string | undefined {
  if (buf.length < 3) return undefined;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WAVE') return 'audio/wav';
  if (buf.subarray(0, 3).toString('latin1') === 'ID3') return 'audio/mpeg';
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) return 'audio/mpeg'; // MPEG frame sync
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return buf.subarray(8, 12).toString('latin1').trim() === 'qt' ? 'video/quicktime' : 'video/mp4';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return undefined;
}

/** Whether a model accepts this media type (its `images` / `audio` / `video` capability). */
export function modelSees(model: { images?: boolean; audio?: boolean; video?: boolean }, mediaType: string): boolean {
  const kind = mediaKind(mediaType);
  if (!kind) return false;
  const capability = kind === 'image' ? model.images : kind === 'audio' ? model.audio : model.video;
  return Boolean(capability);
}
