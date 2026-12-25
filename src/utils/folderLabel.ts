/**
 * @description How a bound folder is written for a person. `WORK_ROOT` itself is stored as `.`, which says nothing to anybody:
 * it reads as its own folder's name with the word for «root», in the reader's language.
 */

import * as path from 'path';
import { t } from '../i18n';
import { rootSubdir } from '../validation';

/** The work root's own folder name; the path itself for a root that has none (`/`). */
export function getRootFolderName(workRoot: string): string {
  return path.basename(workRoot) || workRoot;
}

/** «<folder> (root)»: `folder` is the work root's name, or its full path where the screen shows paths. */
export function formatRootLabel(folder: string): string {
  return t('folder.rootLabel', { folder });
}

/** The label of the binding `subdir` under `workRoot`: any folder but the root reads as it is bound. */
export function formatFolderLabel(subdir: string, workRoot: string): string {
  if (subdir !== rootSubdir) return subdir;
  return formatRootLabel(getRootFolderName(workRoot));
}
