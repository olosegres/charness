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

/** Is `inner` the folder `folder` itself or inside it? */
function checkContainsPath(folder: string, inner: string): boolean {
  const relativePath = path.relative(folder, inner);
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

/** Every entry under `directory` that is no folder, relative to it. A link is one, whatever it points at. */
function listFiles(directory: string, prefix = ''): string[] {
  return fs.readdirSync(path.join(directory, prefix), { withFileTypes: true }).flatMap((entry) => {
    const entryPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    return entry.isDirectory() ? listFiles(directory, entryPath) : [entryPath];
  });
}

function readManifest(outputDir: string): Set<string> | null {
  const manifestPath = path.join(outputDir, buildManifestFileName);
  if (!fs.existsSync(manifestPath)) return null;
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
  const files = listFiles(outputDir);
  if (files.length === 0) return;
  const built = readManifest(outputDir);
  if (!built) throw new SiteError(`${outputDir} holds something that is no earlier build: name an empty folder`);
  // A build writes plain files only, so a link is foreign even under a name the build wrote.
  const foreign = files.filter((file) => (file !== buildManifestFileName && !built.has(file)) || !fs.lstatSync(path.join(outputDir, file)).isFile());
  if (foreign.length > 0) throw new SiteError(`${outputDir} holds what no build wrote (${foreign.slice(0, 3).join(', ')}): move it away first`);
  for (const file of files) dataDirFs.unlinkSync(path.join(outputDir, file));
  removeEmptyFolders(outputDir);
}

export function writeSite(plan: SitePlan, { outputDir, repositoryRoot, docsDir }: OutputFolders): void {
  if (checkContainsPath(docsDir, outputDir) || checkContainsPath(outputDir, repositoryRoot)) throw new SiteError(`${outputDir} is no folder to build into`);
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
