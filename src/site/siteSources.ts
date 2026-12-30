/** The repository's sources of the site: the CHANGELOG, the records and `docs/`. The only reading `planSite` needs. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PictureSize } from './guidePages';
import { changelogFileName, releaseRecordsFileName, type SiteSources } from './planSite';

export const repositoryRoot = path.resolve(__dirname, '..', '..');
export const docsDir = path.join(repositoryRoot, 'docs');

const pngSignature = '89504e470d0a1a0a';
/** The signature, the IHDR chunk's length and type, then width and height. */
const pngHeaderLength = 24;
const pngWidthOffset = 16;
const pngHeightOffset = 20;

function readRepositoryFile(filePath: string): string {
  return fs.readFileSync(path.join(repositoryRoot, filePath), 'utf8');
}

function listDocsFiles(): string[] {
  return fs
    .readdirSync(docsDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(docsDir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}

function readPictureSize(docsPath: string): PictureSize | null {
  const header = fs.readFileSync(path.join(docsDir, docsPath)).subarray(0, pngHeaderLength);
  if (header.length < pngHeaderLength || header.toString('hex', 0, pngSignature.length / 2) !== pngSignature) return null;
  return { width: header.readUInt32BE(pngWidthOffset), height: header.readUInt32BE(pngHeightOffset) };
}

/** GitHub's anchors of a file's headings; `null` when the repository has no such file. */
function getFileAnchors(filePath: string): ReadonlySet<string> | null {
  const absolutePath = path.join(repositoryRoot, filePath);
  if (!absolutePath.startsWith(`${repositoryRoot}${path.sep}`) || !fs.existsSync(absolutePath)) return null;
  const anchors = new Set<string>();
  for (const [, heading] of fs.readFileSync(absolutePath, 'utf8').matchAll(/^#{1,6}\s+(.*)$/gm)) {
    const slug = heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    let anchor = slug;
    for (let number = 1; anchors.has(anchor); number += 1) anchor = `${slug}-${number}`;
    anchors.add(anchor);
  }
  return anchors;
}

/** @description The repository's own sources of the site, as a build reads them. */
export function readSiteSources(): SiteSources {
  return {
    changelog: readRepositoryFile(changelogFileName),
    releaseRecords: readRepositoryFile(releaseRecordsFileName),
    docsFiles: listDocsFiles(),
    readDocsFile: (docsPath) => fs.readFileSync(path.join(docsDir, docsPath), 'utf8'),
    readPictureSize,
    getFileAnchors,
  };
}
