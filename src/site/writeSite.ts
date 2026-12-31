/**
 * The built site on disk. An output folder is replaced only when it is an earlier build: the manifest the build leaves in it lists
 * every file it wrote, only those are removed, and a folder holding anything else is left alone.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { dataDirFs } from '../dataDirFs';
import type { SitePlan } from './planSite';
import { SiteError } from './siteFacts';

/** A hidden file: the Pages upload leaves it out. */
export const buildManifestFileName = '.site-build.json';

const manifestSchema = z.object({ files: z.array(z.string()) });

export interface OutputFolders {
  outputDir: string;
  repositoryRoot: string;
  docsDir: string;
}

/** Is there anything at `target`, a link that leads nowhere included? Below a file there is nothing. */
function checkIsThere(target: string): boolean {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** Where `target` really is: links are followed through its nearest existing part, so that an alias of a folder is that folder. */
function getRealPath(target: string): string {
  let existing = path.resolve(target);
  const missing: string[] = [];
  while (!checkIsThere(existing)) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(existing);
  } catch {
    throw new SiteError(`${target}: ${existing} is a link that leads nowhere`);
  }
  if (missing.length > 0 && !fs.statSync(realPath).isDirectory()) throw new SiteError(`${target} is no folder to build into`);
  return path.join(realPath, ...missing);
}

/** Which folder or file is at `target`, however its path is spelled; `null` when there is none. */
function getIdentity(target: string): string | null {
  const stats = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
  return stats ? `${stats.dev}:${stats.ino}` : null;
}

/**
 * Is `inner` the folder `folder` or inside it? Told by which folders are on the way, not by their spelling: a filesystem that
 * ignores case takes `DOCS` for `docs`, and no comparison of paths would know.
 */
function checkIsInside(folder: string, inner: string): boolean {
  const identity = getIdentity(folder);
  if (identity === null) return false;
  let current = inner;
  while (getIdentity(current) !== identity && current !== path.dirname(current)) current = path.dirname(current);
  return getIdentity(current) === identity;
}

/** Every entry under `directory` that is no folder, relative to it. A link is one, whatever it points at. */
function listFiles(directory: string, prefix = ''): string[] {
  return fs.readdirSync(path.join(directory, prefix), { withFileTypes: true }).flatMap((entry) => {
    const entryPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    return entry.isDirectory() ? listFiles(directory, entryPath) : [entryPath];
  });
}

/** The files the build in the output folder wrote; `null` when it holds no build's manifest. */
function readManifest(outputDir: string): Set<string> | null {
  const manifestPath = path.join(outputDir, buildManifestFileName);
  const stats = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!stats) return null;
  // Looked at before it is read: a pipe would hold the read for ever, a link would answer with another folder's manifest.
  if (!stats.isFile()) throw new SiteError(`${manifestPath} is not a file a build wrote: name an empty folder`);
  try {
    return new Set(manifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))).files);
  } catch {
    return null;
  }
}

/** Remove the folders under `directory` that hold nothing, `directory` itself kept. */
function removeEmptyFolders(directory: string): void {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(directory, entry.name);
    removeEmptyFolders(folder);
    if (fs.readdirSync(folder).length === 0) dataDirFs.rmdirSync(folder);
  }
}

/** Remove the earlier build in the output folder, or refuse the folder. */
function removeEarlierBuild(outputDir: string): void {
  const built = readManifest(outputDir);
  const files = listFiles(outputDir);
  if (files.length === 0) return;
  if (!built) throw new SiteError(`${outputDir} holds something that is no earlier build: name an empty folder`);
  // A build writes plain files only, so a link is foreign even under a name the build wrote.
  const foreign = files.filter((file) => (file !== buildManifestFileName && !built.has(file)) || !fs.lstatSync(path.join(outputDir, file)).isFile());
  if (foreign.length > 0) throw new SiteError(`${outputDir} holds what no build wrote (${foreign.slice(0, 3).join(', ')}): move it away first`);
  for (const file of files) dataDirFs.unlinkSync(path.join(outputDir, file));
  removeEmptyFolders(outputDir);
}

export function writeSite(plan: SitePlan, folders: OutputFolders): void {
  const outputDir = getRealPath(folders.outputDir);
  const docsDir = getRealPath(folders.docsDir);
  const stats = fs.statSync(outputDir, { throwIfNoEntry: false });
  const isUsable = !checkIsInside(docsDir, outputDir) && !checkIsInside(outputDir, getRealPath(folders.repositoryRoot)) && (stats?.isDirectory() ?? true);
  if (!isUsable) throw new SiteError(`${folders.outputDir} is no folder to build into`);
  dataDirFs.mkdirSync(outputDir, { recursive: true });
  removeEarlierBuild(outputDir);
  const getTarget = (sitePath: string): string => {
    const target = path.join(outputDir, sitePath);
    dataDirFs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  };
  // The manifest first: a build that stops half-way can be built over.
  dataDirFs.writeFileSync(getTarget(buildManifestFileName), JSON.stringify({ files: [...plan.copiedFiles, ...plan.pages.keys()] }));
  for (const sitePath of plan.copiedFiles) dataDirFs.copyFileSync(path.join(docsDir, sitePath), getTarget(sitePath));
  for (const [sitePath, content] of plan.pages) dataDirFs.writeFileSync(getTarget(sitePath), content);
}
