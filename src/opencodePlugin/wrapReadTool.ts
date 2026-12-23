/**
 * @description `read` with a summary: a large prose file asked for whole is answered for the caller's `intent` instead.
 * Everything else is the built-in's own result.
 */

import * as path from 'node:path';
import type { PluginContext, ReadInput, ReadOutput, ToolContext, ToolDefinition, ToolResult } from './openCodeApi';
import { createSourceLines, findSummaryModel, getBoundedLines, largeSourceBytes, maxSourceChars, summarizeText, type SourceLine } from './summarizeText';

const proseExtensions = new Set(['.md', '.markdown', '.mdx', '.rst', '.adoc', '.txt', '.text']);
/** A skill's file is instructions to follow as written. */
const skillUriPrefix = 'skill://';

const readInputSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'File or directory to read' },
    offset: { type: 'integer', description: 'The line or directory entry to start reading from (1-based)' },
    limit: { type: 'integer', minimum: 0, description: 'The maximum number of lines or directory entries to read (defaults to and capped at 2000)' },
    intent: {
      type: 'string',
      description: 'What you want to learn from this read. A large prose file (Markdown, plain text) read without offset and limit is answered with a summary for this intent instead of its full text.',
    },
    force_original: { type: 'boolean', description: 'true: no summary. A large file then has to be read in ranges, with offset and limit.' },
  },
  required: ['path', 'intent'],
  additionalProperties: false,
};

type ReadResult = ToolResult<ReadOutput>;

interface TextPages {
  lines: SourceLine[];
  bytes: number;
  /** The line to go on from, when the file holds more than was read. */
  next?: number;
  /** Lines too long for a page: the built-in gives no text for them. */
  skippedLines: number[];
}

function addPage(pages: TextPages, result: ReadResult): void {
  const { content = '', offset = 1, next } = result.output ?? {};
  pages.next = next;
  if (content === '' && (next !== undefined || result.metadata?.truncated === true)) {
    pages.skippedLines.push(offset);
    return;
  }
  pages.lines.push(...createSourceLines(content, offset));
  pages.bytes += Buffer.byteLength(content);
}

/** @description The file from its first page on, page by page, to its end or to what one summary takes. */
async function getTextPages(
  first: ReadResult,
  readPage: (offset: number) => Promise<ReadResult>,
): Promise<TextPages> {
  const pages: TextPages = { lines: [], bytes: 0, skippedLines: [] };
  addPage(pages, first);
  let chars = first.output?.content?.length ?? 0;
  while (pages.next !== undefined && chars < maxSourceChars) {
    const page = await readPage(pages.next);
    if (page.output?.type !== 'text') break;
    addPage(pages, page);
    chars += page.output.content?.length ?? 0;
  }
  return pages;
}

function getKibibytes(pages: TextPages): string {
  return `${pages.next === undefined ? '' : 'over '}${Math.ceil(pages.bytes / 1024)} KiB`;
}

export function wrapReadTool(context: PluginContext, tool: ToolDefinition<ReadInput, ReadOutput>): void {
  const readExactly = tool.execute;
  tool.input = readInputSchema;
  tool.execute = async (input: ReadInput, toolContext: ToolContext) => {
    const { intent = '', force_original: isOriginalForced, ...builtInInput } = input;
    const first = await readExactly(builtInInput, toolContext);
    const { path: filePath, offset, limit } = builtInInput;
    const page = first.output;
    const isAskedWhole = offset === undefined && limit === undefined && !toolContext.codemode && !filePath.startsWith(skillUriPrefix);
    if (!isAskedWhole || !proseExtensions.has(path.extname(filePath).toLowerCase()) || page?.type !== 'text') return first;
    if (page.next === undefined && Buffer.byteLength(page.content ?? '') <= largeSourceBytes) return first;
    const model = await findSummaryModel(context, toolContext);
    if (model === undefined) return first;
    const pages = await getTextPages(first, (pageOffset) => readExactly({ path: filePath, offset: pageOffset }, toolContext));
    if (pages.next === undefined && pages.bytes <= largeSourceBytes) return first;
    if (isOriginalForced) {
      return {
        ...first,
        content: `${filePath} is ${getKibibytes(pages)}: too large to return whole. For its exact text call read with offset and limit (at most 2000 lines a call).`,
      };
    }
    const source = getBoundedLines(pages.lines);
    const summary = await summarizeText(context, { model, subject: filePath, intent, numberedSource: source.text });
    if (!summary.isMade) {
      const start = typeof first.content === 'string' ? first.content : '';
      return {
        ...first,
        content: `[No summary of ${filePath} (${summary.reason}). Its start follows as it is; read further with offset and limit.]\n\n${start}`,
      };
    }
    const notes = [
      `[Summary by ${model.id} of ${filePath} (${getKibibytes(pages)}) for your intent. Not the exact text: read exact lines with offset and limit.]`,
      summary.text,
    ];
    if (source.isCut || pages.next !== undefined) {
      notes.push(`[Partial: only lines up to ${source.lastNumber} were summarized; continue at offset ${source.lastNumber + 1}.]`);
    }
    if (pages.skippedLines.length > 0) {
      notes.push(`[Too long for a page and not in the summary: line ${pages.skippedLines.join(', ')}.]`);
    }
    return { ...first, content: notes.join('\n\n') };
  };
}
