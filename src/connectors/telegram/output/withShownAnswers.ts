import type { OutputTransport } from '../../../types';
import type { SessionKey } from '../../../sessionKey';
import { openCodeBlockAgain } from '../../../utils/codeBlocks';
import type { ShownAnswers } from '../../../utils/shownAnswers';
import { getGroupDeltaContinuation, getOutputJoint } from '../outputFlushPlan';

export interface ShownAnswersTransportPorts {
  shownAnswers: Pick<ShownAnswers<SessionKey>, 'noteQueued' | 'notePassedOver' | 'closeMessage'>;
  checkOutputsDeltas(key: SessionKey): boolean;
  /** Whether a text that goes on has a message to go on in; without one it opens a message of its own. */
  checkIsMessageOpen(key: SessionKey): boolean;
}

/**
 * @description The way of every agent text into a topic's output: told to the ledger of shown answers, and with its code block opened
 * again where the text goes on in a new message — the bot restarted, the person wrote in the middle of the block, a private chat's draft
 * was finished at a pause.
 */
export function withShownAnswers(transport: OutputTransport, ports: ShownAnswersTransportPorts): OutputTransport {
  return {
    ...transport,
    deliverOutput(key, output, meta) {
      let text = output;
      if (meta?.openCodeBlock && !ports.checkIsMessageOpen(key)) {
        text = openCodeBlockAgain(output, meta.openCodeBlock);
        ports.shownAnswers.closeMessage(key);
      }
      // It only closed the block, which the message before shows closed.
      if (text === '') {
        if (meta?.position) ports.shownAnswers.notePassedOver(key, meta.position);
        return;
      }
      const startsNewParagraph = meta?.startsNewParagraph === true;
      const isContinuation = getGroupDeltaContinuation(meta?.isContinuation === true, ports.checkOutputsDeltas(key), startsNewParagraph);
      ports.shownAnswers.noteQueued(key, text, meta?.position, getOutputJoint(isContinuation, startsNewParagraph));
      transport.deliverOutput(key, text, meta);
    },
  };
}
