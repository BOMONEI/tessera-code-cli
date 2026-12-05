import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import type { ImageInput } from '../agent/agent.js';
import { MEDIA_TYPES, mediaKind, sniffMediaType } from '../agent/media.js';

export { sniffMediaType };

/** Largest screenshot or image attached whole (providers commonly cap images around 5 MB). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Audio and video files are carried whole too; 50 MB is ~67 MB of base64 in the request. */
const MAX_AV_BYTES = 50 * 1024 * 1024;
/** Larger images are scaled down first (providers commonly cap images around 5 MB). */
const SHRINK_ABOVE = 4 * 1024 * 1024;

function toMedia(buf: Buffer): ImageInput | undefined {
  const mediaType = sniffMediaType(buf);
  if (!mediaType || !mediaKind(mediaType)) return undefined;
  const cap = mediaKind(mediaType) === 'image' ? MAX_IMAGE_BYTES : MAX_AV_BYTES;
  if (buf.length > cap) return undefined;
  return { data: buf.toString('base64'), mediaType };
}

/** An image, kept for the clipboard path (screenshots are always images). */
const toImage = toMedia;

function run(cmd: string, args: string[]): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'buffer', maxBuffer: MAX_IMAGE_BYTES * 2, timeout: 5000 }, (err, out) => resolve(err ? undefined : out));
  });
}

/** Scales a large image file down (macOS `sips`, Windows .NET drawing via PowerShell); returns the file to use. */
async function shrink(file: string): Promise<string> {
  if (statSync(file).size <= SHRINK_ABOVE) return file;
  const out = file.replace(/(\.\w+)?$/, '-small.jpg');
  if (process.platform === 'darwin') {
    await run('sips', ['-Z', '2048', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', file, '--out', out]);
  } else if (process.platform === 'win32') {
    await run('powershell', [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Image]::FromFile('${file.replace(/'/g, "''")}'); ` +
        `$w=2048; $h=[int]($i.Height*$w/$i.Width); $s=New-Object System.Drawing.Bitmap($w,$h); ` +
        `$g=[System.Drawing.Graphics]::FromImage($s); $g.InterpolationMode='HighQualityBicubic'; ` +
        `$g.DrawImage($i,0,0,$w,$h); $s.Save('${out.replace(/'/g, "''")}',[System.Drawing.Imaging.ImageFormat]::Jpeg); ` +
        `$g.Dispose(); $s.Dispose(); $i.Dispose()`,
    ]);
  } else {
    await run('magick', [file, '-resize', '2048x2048>', '-quality', '80', out]);
  }
  return existsSync(out) ? out : file;
}

export type ClipboardImage = { image: ImageInput } | { error: string } | undefined;

/** The image currently on the system clipboard (screenshots, copied images); undefined when there is none. */
export async function readClipboardImage(): Promise<ClipboardImage> {
  const dir = mkdtempSync(join(tmpdir(), 'tessera-clip-'));
  const file = join(dir, 'clip.png');
  try {
    if (process.platform === 'darwin') {
      // The path goes in as an argument, never into the script text.
      const script = [
        'on run argv',
        'set png to (the clipboard as «class PNGf»)',
        'set f to open for access POSIX file (item 1 of argv) with write permission',
        'write png to f',
        'close access f',
        'end run',
      ];
      await run('osascript', [...script.flatMap((line) => ['-e', line]), file]);
    } else if (process.platform === 'linux') {
      const out = (await run('wl-paste', ['--no-newline', '--type', 'image/png'])) ?? (await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']));
      if (out?.length) writeFileSync(file, out);
    } else if (process.platform === 'win32') {
      // The path goes in through the environment, never into the command text.
      const out = await new Promise<Buffer | undefined>((resolve) =>
        execFile(
          'powershell',
          ['-NoProfile', '-Command', "Add-Type -AssemblyName System.Drawing; $i = Get-Clipboard -Format Image; if ($i) { $i.Save($env:TESSERA_CLIP_PNG, [System.Drawing.Imaging.ImageFormat]::Png); 'ok' } else { 'none' }"],
          { encoding: 'buffer', timeout: 5000, env: { ...process.env, TESSERA_CLIP_PNG: file } },
          (err) => resolve(err ? undefined : Buffer.alloc(0)),
        ),
      );
      if (out === undefined) return { error: 'Could not read the clipboard (PowerShell failed).' };
    }
    if (!existsSync(file) || statSync(file).size === 0) return undefined;
    const buf = readFileSync(await shrink(file));
    if (buf.length > MAX_IMAGE_BYTES) return { error: `The clipboard image is ${(buf.length / 1048576).toFixed(1)} MB; the limit is ${MAX_IMAGE_BYTES / 1048576} MB.` };
    const image = toImage(buf);
    return image ? { image } : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Media files in dropped or pasted text: one or more absolute paths (quoted, backslash-escaped spaces, ~/ or
 * file:// URLs), which is what dragging files into a terminal produces — images, audio (wav/mp3) and video
 * (mp4/webm/mov), each sent with the prompt when the model accepts that kind. Relative paths stay text
 * ("optimize assets/logo.png" is about the file, not its pixels). Returns undefined unless every token is an
 * existing media file.
 */
export function mediaFromPaths(text: string): Array<ImageInput & { name: string }> | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 4000) return undefined;
  const tokens = trimmed.match(/'[^']+'|"[^"]+"|(?:\\.|[^\s\\])+/g) ?? [];
  const out: Array<ImageInput & { name: string }> = [];
  for (const token of tokens) {
    // Terminals escape spaces when dragging ("path\ with\ spaces"); unescape those without eating the backslashes
    // of a Windows path (C:\Users\...).
    let path = token.replace(/^(['"])(.*)\1$/, '$2').replace(/\\ /g, ' ');
    if (path.startsWith('file://')) path = decodeURIComponent(path.slice('file://'.length));
    if (path.startsWith('~/') || path.startsWith('~\\')) path = join(homedir(), path.slice(2));
    const ext = extname(path).toLowerCase();
    const type = MEDIA_TYPES[ext];
    if (!isAbsolute(path) || !type || !existsSync(path)) return undefined;
    if (statSync(path).size > (mediaKind(type) === 'image' ? MAX_IMAGE_BYTES : MAX_AV_BYTES)) return undefined;
    const media = toMedia(readFileSync(path));
    if (!media) return undefined;
    out.push({ ...media, name: basename(path) });
  }
  return out.length ? out : undefined;
}
