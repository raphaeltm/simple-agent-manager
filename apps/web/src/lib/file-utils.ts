import {
  normalizeMimeType,
  resolveEffectiveMimeType,
  sanitizeFilename,
} from '@simple-agent-manager/shared';

import { positiveIntEnv } from './positive-int-env';

/** Image file extensions that can be rendered inline via <img> tag. */
const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'webp',
  'avif',
  'ico',
  'bmp',
]);

/** MIME types that support inline preview. SVG excluded — script risk in iframe. */
const PREVIEWABLE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
]);

/** Video types a browser plays in <video>. Keep in sync with apps/api/src/services/file-serving-policy.ts */
const PREVIEWABLE_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
]);

/** Audio types a browser plays in <audio>. Keep in sync with apps/api/src/services/file-serving-policy.ts */
const PREVIEWABLE_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/flac',
]);

const PREVIEWABLE_MIMES = new Set([
  ...PREVIEWABLE_IMAGE_MIMES,
  ...PREVIEWABLE_VIDEO_MIMES,
  ...PREVIEWABLE_AUDIO_MIMES,
  'application/pdf',
  'text/markdown',
  'text/html',
]);

/** Check if a file path is a renderable image based on extension. */
export function isImageFile(filePath: string): boolean {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_EXTENSIONS.has(ext);
}

/** Check if a file path is an SVG file. */
export function isSvgFile(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.svg');
}

/** Strip MIME parameters (e.g. "; charset=utf-8") and return the base type. */
export function baseMimeType(mimeType: string): string {
  return normalizeMimeType(mimeType);
}

// The preview predicates take an optional `filename`. When the stored MIME type
// is octet-stream/empty (common for agent-uploaded files whose type was derived
// on a minimal image without /etc/mime.types), the effective type is recovered
// from the filename extension via `resolveEffectiveMimeType`. A meaningful
// stored type is always trusted, so passing a filename never weakens an explicit
// type. Filename is optional to preserve backward compatibility.

/** Check if a file's MIME type supports inline preview. */
export function isPreviewableMime(mimeType: string, filename?: string): boolean {
  return PREVIEWABLE_MIMES.has(resolveEffectiveMimeType(mimeType, filename));
}

/** Check if a MIME type is a previewable image (not SVG, not PDF). */
export function isPreviewableImageMime(mimeType: string, filename?: string): boolean {
  return PREVIEWABLE_IMAGE_MIMES.has(resolveEffectiveMimeType(mimeType, filename));
}

/** Check if a MIME type is a video the preview can play. */
export function isVideoMime(mimeType: string, filename?: string): boolean {
  return PREVIEWABLE_VIDEO_MIMES.has(resolveEffectiveMimeType(mimeType, filename));
}

/** Check if a file is audio the preview API serves and a browser plays. */
export function isAudioMime(mimeType: string, filename?: string): boolean {
  return PREVIEWABLE_AUDIO_MIMES.has(resolveEffectiveMimeType(mimeType, filename));
}

/** Check if a MIME type is PDF. */
export function isPdfMime(mimeType: string, filename?: string): boolean {
  return resolveEffectiveMimeType(mimeType, filename) === 'application/pdf';
}

/** Check if a MIME type is markdown. */
export function isMarkdownMime(mimeType: string, filename?: string): boolean {
  return resolveEffectiveMimeType(mimeType, filename) === 'text/markdown';
}

/** Check if a MIME type is HTML. */
export function isHtmlMime(mimeType: string, filename?: string): boolean {
  return resolveEffectiveMimeType(mimeType, filename) === 'text/html';
}

/** Default threshold for inline rendering (0–10 MB). Override via VITE_FILE_PREVIEW_INLINE_MAX_BYTES. */
const DEFAULT_FILE_PREVIEW_INLINE_MAX_BYTES = 10 * 1024 * 1024;
// A mistyped override gives the default: `size > NaN` is never true, which would lift the ceiling.
export const FILE_PREVIEW_INLINE_MAX_BYTES = positiveIntEnv(
  import.meta.env.VITE_FILE_PREVIEW_INLINE_MAX_BYTES,
  DEFAULT_FILE_PREVIEW_INLINE_MAX_BYTES
);

/** Threshold above which only download is offered (> 50 MB). Override via VITE_FILE_PREVIEW_LOAD_MAX_BYTES. */
const DEFAULT_FILE_PREVIEW_LOAD_MAX_BYTES = 50 * 1024 * 1024;
export const FILE_PREVIEW_LOAD_MAX_BYTES = positiveIntEnv(
  import.meta.env.VITE_FILE_PREVIEW_LOAD_MAX_BYTES,
  DEFAULT_FILE_PREVIEW_LOAD_MAX_BYTES
);

/** Format file size as human-readable string. */
export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
}

/** Map file extensions to Prism language identifiers. */
const EXT_TO_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  go: 'go',
  py: 'python',
  css: 'css',
  html: 'markup',
  htm: 'markup',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  md: 'markdown',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  dockerfile: 'docker',
  toml: 'toml',
  sql: 'sql',
  rs: 'rust',
  rb: 'ruby',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  h: 'c',
  hpp: 'cpp',
  xml: 'markup',
  svg: 'markup',
  graphql: 'graphql',
  gql: 'graphql',
};

/** Detect syntax highlighting language from a file path. */
export function detectLanguage(filePath: string): string {
  const filename = filePath.split('/').pop() ?? '';
  const lower = filename.toLowerCase();
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'docker';
  if (lower === 'makefile') return 'makefile';
  const ext = lower.split('.').pop() ?? '';
  return EXT_TO_LANG[ext] ?? '';
}

/**
 * Return `file` with a name the upload API accepts. Unsafe characters are
 * replaced rather than rejected; the original File is returned untouched when
 * its name is already safe.
 */
export function withSafeFilename(file: File): File {
  const name = sanitizeFilename(file.name);
  if (name === file.name) return file;
  return new File([file], name, { type: file.type, lastModified: file.lastModified });
}
