#!/usr/bin/env -S npx tsx
/**
 * Optimize feature screenshots in public/images/features/.
 *
 * The Playwright marketing-shot specs (apps/web/tests/playwright/marketing-shots-*.spec.ts)
 * write PNGs here. For every *.png in that directory this script writes a same-named .webp
 * (capped at a max width, default 1920px) and then deletes the PNG: the site serves WebP
 * only (OptimizedFeatureImage.astro), and PNG copies would only bloat the repository.
 * Re-run it after generating screenshots, before committing.
 *
 * Usage: pnpm --filter @simple-agent-manager/www optimize:features
 */
import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const MAX_WIDTH = Number(process.env.FEATURE_IMAGE_MAX_WIDTH ?? 1920);
const WEBP_QUALITY = Number(process.env.FEATURE_IMAGE_WEBP_QUALITY ?? 82);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FEATURES_DIR = path.resolve(__dirname, '../public/images/features');

async function listPngFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.png'))
    .map((entry) => path.join(dir, entry.name));
}

async function optimizeOne(pngPath: string): Promise<void> {
  const webpPath = pngPath.replace(/\.png$/i, '.webp');
  const { width = 0 } = await sharp(pngPath).metadata();

  await sharp(pngPath)
    .resize({ width: MAX_WIDTH, withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY })
    .toFile(webpPath);

  const pngKb = ((await stat(pngPath)).size / 1024).toFixed(0);
  const webpKb = ((await stat(webpPath)).size / 1024).toFixed(0);
  await unlink(pngPath);
  const resizeNote = width > MAX_WIDTH ? ` (resized to ${MAX_WIDTH}px wide)` : '';
  console.log(
    `${path.basename(pngPath)}${resizeNote} -> ${path.basename(webpPath)} (png ${pngKb}KB removed, webp ${webpKb}KB)`
  );
}

async function main(): Promise<void> {
  let pngFiles: string[];
  try {
    pngFiles = await listPngFiles(FEATURES_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      console.log(`No such directory: ${FEATURES_DIR} — nothing to optimize.`);
      return;
    }
    throw error;
  }

  if (pngFiles.length === 0) {
    console.log(`No PNG files found in ${FEATURES_DIR}.`);
    return;
  }

  console.log(`Optimizing ${pngFiles.length} screenshot(s) in ${FEATURES_DIR}...`);
  for (const pngPath of pngFiles) {
    await optimizeOne(pngPath);
  }
  console.log('Done.');
}

try {
  await main();
} catch (error) {
  console.error('optimize-feature-images failed:', error);
  process.exitCode = 1;
}
