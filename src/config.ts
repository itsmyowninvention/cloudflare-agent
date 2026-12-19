import type { PiModel } from 'agents/harness/pi';

/**
 * The model a new agent starts with, on the Zhipu coding plan: pi-ai's
 * `zai-coding-cn` provider, which calls open.bigmodel.cn with the
 * `ZAI_CODING_CN_API_KEY` secret. The provider lists this model, and two more
 * a session can switch to: `glm-5.3` and `glm-5.3-flash`.
 */
export const DEFAULT_MODEL: PiModel = { provider: 'zai-coding-cn', id: 'glm-5.4' };

/** `DEFAULT_MODEL` as one word, `provider/model`, for the page to show. */
export const DEFAULT_MODEL_NAME = `${DEFAULT_MODEL.provider}/${DEFAULT_MODEL.id}`;
