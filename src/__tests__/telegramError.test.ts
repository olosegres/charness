import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsDeliveryAmbiguousError, checkIsMessageDeletionRefusedError, checkIsMessageNotFoundError, checkIsNetworkError, checkIsRetryableTelegramError, checkIsStaleAnswerCallbackQueryError } from '../utils/telegramError';

describe('checkIsStaleAnswerCallbackQueryError', () => {
  it('matches stale answerCallbackQuery Telegram 400 errors', () => {
    assert.equal(
      checkIsStaleAnswerCallbackQueryError({
        response: { error_code: 400, description: 'Bad Request: query is too old and response timeout expired or query ID is invalid' },
        on: { method: 'answerCallbackQuery' },
      }),
      true,
    );
  });

  it('does not match unrelated Telegram 400 errors', () => {
    assert.equal(
      checkIsStaleAnswerCallbackQueryError({
        response: { error_code: 400, description: 'Bad Request: message is not modified' },
        on: { method: 'editMessageText' },
      }),
      false,
    );
  });
});

describe('checkIsMessageDeletionRefusedError', () => {
  it('matches the refusals to delete: no right, and a message Telegram will not delete', () => {
    for (const description of ['Bad Request: message can\'t be deleted', 'Bad Request: message can\'t be deleted for everyone', 'Bad Request: not enough rights to delete a message', 'Bad Request: CHAT_ADMIN_REQUIRED', 'Forbidden: not enough rights']) {
      assert.equal(checkIsMessageDeletionRefusedError({ response: { error_code: 400, description }, on: { method: 'deleteMessage' } }), true, description);
    }
  });

  it('does not match a message that is not there, a 429, a network failure or a thrown string: a later try may work', () => {
    assert.equal(checkIsMessageDeletionRefusedError({ response: { error_code: 400, description: 'Bad Request: message to delete not found' } }), false);
    assert.equal(checkIsMessageDeletionRefusedError({ response: { error_code: 429, description: 'Too Many Requests: retry after 5' } }), false);
    assert.equal(checkIsMessageDeletionRefusedError(new Error('socket hang up')), false);
    assert.equal(checkIsMessageDeletionRefusedError('nope'), false);
  });
});

describe('checkIsMessageNotFoundError', () => {
  it('matches the Bot API\'s answer for a message that is not there any more, as a delete or an edit meets it', () => {
    assert.equal(checkIsMessageNotFoundError({ response: { error_code: 400, description: 'Bad Request: message to delete not found' }, on: { method: 'deleteMessage' } }), true);
    assert.equal(checkIsMessageNotFoundError({ response: { error_code: 400, description: 'Bad Request: message to edit not found' }, on: { method: 'editMessageReplyMarkup' } }), true);
  });

  it('does not match a message Telegram refuses to delete, nor anything that is no Telegram error', () => {
    assert.equal(checkIsMessageNotFoundError({ response: { error_code: 400, description: 'Bad Request: message can\'t be deleted' }, on: { method: 'deleteMessage' } }), false);
    assert.equal(checkIsMessageNotFoundError(new Error('message to delete not found')), false);
    assert.equal(checkIsMessageNotFoundError(null), false);
  });
});

describe('checkIsRetryableTelegramError', () => {
  it('is true for a call Telegram never answered, a 429 and a 5xx — the moments a later try can fix', () => {
    assert.equal(checkIsRetryableTelegramError(new Error('request to https://api.telegram.org failed, reason: socket hang up')), true, 'no Bot API answer at all');
    assert.equal(checkIsRetryableTelegramError({ response: { error_code: 429, description: 'Too Many Requests: retry after 5' } }), true);
    assert.equal(checkIsRetryableTelegramError({ response: { error_code: 500, description: 'Internal Server Error' } }), true);
    assert.equal(checkIsRetryableTelegramError({ response: { error_code: 502, description: 'Bad Gateway' } }), true);
    assert.equal(checkIsRetryableTelegramError('a thrown string'), true, 'whatever is not a Telegram answer is treated as a bad moment');
  });

  it('is false for a final answer: the message is gone, too old to delete, or the bot lost its right', () => {
    assert.equal(checkIsRetryableTelegramError({ response: { error_code: 400, description: 'Bad Request: message to delete not found' } }), false);
    assert.equal(checkIsRetryableTelegramError({ response: { error_code: 400, description: 'Bad Request: message can\'t be deleted' } }), false);
    assert.equal(checkIsRetryableTelegramError({ response: { error_code: 403, description: 'Forbidden: bot was kicked from the supergroup chat' } }), false);
    assert.equal(checkIsRetryableTelegramError({ response: { error_code: 404, description: 'Not Found' } }), false);
  });
});

describe('checkIsNetworkError', () => {
  it('is true for what the network does: node-fetch\'s FetchError, a Node socket or DNS code, «socket hang up», «network timeout»', () => {
    assert.equal(checkIsNetworkError(Object.assign(new Error('request to https://api.telegram.org/bot/x failed, reason: connect ETIMEDOUT'), { name: 'FetchError', type: 'system' })), true);
    assert.equal(checkIsNetworkError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), true);
    assert.equal(checkIsNetworkError(Object.assign(new Error('x'), { code: 'EAI_AGAIN' })), true);
    assert.equal(checkIsNetworkError(Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' })), true);
    assert.equal(checkIsNetworkError(new Error('request to https://api.telegram.org failed, reason: socket hang up')), true);
    assert.equal(checkIsNetworkError(new Error('network timeout at: https://api.telegram.org/bot/getMe')), true);
  });

  it('is false for a bug of ours, a Bot API answer and anything that is no error object', () => {
    assert.equal(checkIsNetworkError(new TypeError('Cannot read properties of undefined (reading \'chatId\')')), false);
    assert.equal(checkIsNetworkError(new Error('boom')), false);
    assert.equal(checkIsNetworkError(Object.assign(new Error('x'), { code: 'ERR_INVALID_ARG_TYPE' })), false, 'a Node code that is not a network one');
    assert.equal(checkIsNetworkError({ response: { error_code: 400, description: 'Bad Request: chat not found' } }), false);
    assert.equal(checkIsNetworkError('socket hang up'), false, 'a thrown string');
    assert.equal(checkIsNetworkError(null), false);
    assert.equal(checkIsNetworkError(undefined), false);
  });
});

describe('checkIsDeliveryAmbiguousError', () => {
  it('is true when the connection broke or timed out once the request could be on its way: the message may be in the topic', () => {
    assert.equal(checkIsDeliveryAmbiguousError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
    assert.equal(checkIsDeliveryAmbiguousError(new Error('request to https://api.telegram.org failed, reason: socket hang up')), true);
    assert.equal(checkIsDeliveryAmbiguousError(Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' })), true);
  });

  it('is false when the request never left: no such host, a refused connection, a connection that could not be made in time', () => {
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH']) {
      assert.equal(checkIsDeliveryAmbiguousError(Object.assign(new Error('x'), { code })), false, code);
    }
    const connectTimeout = Object.assign(new Error('request to https://api.telegram.org failed, reason: connect ETIMEDOUT 192.0.2.1:443'), { code: 'ETIMEDOUT' });
    assert.equal(checkIsDeliveryAmbiguousError(connectTimeout), false);
  });

  it('is false for an answer of Telegram and for a bug of ours', () => {
    assert.equal(checkIsDeliveryAmbiguousError({ response: { error_code: 502, description: 'Bad Gateway' } }), false);
    assert.equal(checkIsDeliveryAmbiguousError(new TypeError('x is not a function')), false);
  });
});
