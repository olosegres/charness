/**
 * @description The first OpenAI chat models as `GET /api/model` of the pinned OpenCode 2 lists them (2.5.1, newest release first): it
 * opens with models for one field of work, which a topic must not start on by itself.
 */
export const openAiModelIds: readonly string[] = [
  'gpt-6.2-sol-healthcare', 'gpt-6.2-sol-healthcare-fast', 'gpt-6.1-sol-healthcare', 'gpt-6.1-sol-healthcare-fast',
  'gpt-6-astra-healthcare', 'gpt-6-astra-healthcare-fast', 'gpt-6.2-astra-healthcare', 'gpt-6.2-astra-healthcare-fast',
  'gpt-6.2-astra', 'gpt-6.2-astra-fast', 'gpt-6.2-astra-pro', 'gpt-6.2-astra-ultrafast',
  'gpt-6.2-sol', 'gpt-6.2-sol-fast', 'gpt-6.2-sol-pro', 'gpt-6.2-sol-ultrafast',
  'gpt-6-cyber', 'gpt-6.1-terra', 'gpt-6.1-terra-fast', 'gpt-6.1-terra-flex',
  'gpt-6.1-terra-pro', 'gpt-6.1-sol', 'gpt-6.1-sol-fast', 'gpt-6.1-sol-flex',
];
