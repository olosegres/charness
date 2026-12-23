/**
 * @description `webfetch` with a summary: a large prose page is answered for the caller's `intent`, and its exact text is saved
 * to a file the caller can read. Everything else is the built-in's own result.
 */

import { logPluginError } from './logPluginError';
import type { PluginContext, ToolContext, ToolDefinition, WebfetchInput, WebfetchOutput } from './openCodeApi';
import { saveFetchedPage } from './saveFetchedPage';
import { createSourceLines, findSummaryModel, getBoundedLines, largeSourceBytes, summarizeText } from './summarizeText';

const proseContentTypes = new Set(['text/html', 'text/markdown', 'text/plain']);

const webfetchInputSchema = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'The HTTP or HTTPS URL to fetch content from' },
    format: { type: 'string', enum: ['text', 'markdown', 'html'], description: 'The format to return the content in. Defaults to markdown.' },
    timeout: { type: 'number', exclusiveMinimum: 0, maximum: 120, description: 'Optional timeout in seconds (maximum: 120)' },
    intent: {
      type: 'string',
      description: 'What you want to learn from this page. A large page is answered with a summary for this intent; its exact text is saved to a file the answer names.',
    },
  },
  required: ['url', 'intent'],
  additionalProperties: false,
};

function checkIsProseContentType(contentType: string): boolean {
  return proseContentTypes.has(contentType.split(';')[0].trim().toLowerCase());
}

export function wrapWebfetchTool(context: PluginContext, tool: ToolDefinition<WebfetchInput, WebfetchOutput>): void {
  const fetchExactly = tool.execute;
  tool.input = webfetchInputSchema;
  tool.execute = async (input: WebfetchInput, toolContext: ToolContext) => {
    const { intent = '', format = 'markdown', ...rest } = input;
    const result = await fetchExactly({ ...rest, format }, toolContext);
    const { contentType = '', output: page = '' } = result.output ?? {};
    if (toolContext.codemode || !checkIsProseContentType(contentType) || Buffer.byteLength(page) <= largeSourceBytes) return result;
    const model = await findSummaryModel(context, toolContext);
    if (model === undefined) return result;
    let savedPath: string;
    try {
      savedPath = await saveFetchedPage(page);
    } catch (error) {
      // Without the saved file a summary would leave the exact text out of reach.
      logPluginError('a fetched page could not be saved, so it is not summarized', error);
      return result;
    }
    const lines = createSourceLines(page);
    const source = getBoundedLines(lines);
    const summary = await summarizeText(context, { model, subject: rest.url, intent, numberedSource: source.text });
    if (!summary.isMade) {
      const start = getBoundedLines(lines, largeSourceBytes, largeSourceBytes);
      return {
        ...result,
        content: `[No summary of ${rest.url} (${summary.reason}). The whole page is saved to ${savedPath}. Its start follows with line numbers; continue with read of that file at offset ${start.lastNumber + 1}.]\n\n${start.text}`,
      };
    }
    const notes = [
      `[Summary by ${model.id} of ${rest.url} (${Math.ceil(Buffer.byteLength(page) / 1024)} KiB) for your intent. Not the exact text.\nThe whole page is saved to ${savedPath}: read exact lines of it with offset and limit.]`,
      summary.text,
    ];
    if (source.isCut) {
      notes.push(`[Partial: only lines up to ${source.lastNumber} of ${lines.length} were summarized; continue with read of the saved file at offset ${source.lastNumber + 1}.]`);
    }
    return { ...result, content: notes.join('\n\n') };
  };
}
