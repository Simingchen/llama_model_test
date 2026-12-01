const { randomUUID } = require('node:crypto');
const path = require('node:path');
const express = require('express');

const app = express();
const port = Number.parseInt(process.env.PORT || '3000', 10);
const host = process.env.HOST || '127.0.0.1';
const modelPath = path.join(__dirname, 'qwen0.5b.gguf');
const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

let workerStatus = 'loading';
let llama;
let model;
let context;
let session;
let completionQueue = Promise.resolve();

app.use((request, response, next) => {
  // 按 CORS_ORIGIN 配置允许的前端跨域请求，并直接处理预检请求。
  const origin = request.get('origin');
  if (origin && corsOrigins.some((allowed) => allowed === '*' || allowed === origin)) {
    response.set('Access-Control-Allow-Origin', corsOrigins.includes('*') ? '*' : origin);
    response.set('Vary', 'Origin');
    response.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (request.method === 'OPTIONS') return response.sendStatus(204);
  next();
});

app.use(express.json({ limit: '1mb' }));

app.get('/', (_request, response) => {
  response.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/health', (_request, response) => {
  response.status(workerStatus === 'ready' ? 200 : 503).json({ status: workerStatus });
});

/**
 * 将 OpenAI 格式的历史消息转换为 node-llama-cpp 的聊天记录格式。
 * 最新一条用户消息由 completeChat 单独提交，因此这里不包含最后一条。
 */
function toChatHistory(messages) {
  return messages.slice(0, -1).map(({ role, content }) => {
    if (role === 'assistant') return { type: 'model', response: [content] };
    return { type: role, text: content };
  });
}

/**
 * 串行执行一次模型对话，避免多个请求同时修改共享的聊天上下文。
 * @param {Array<{role: string, content: string}>} messages 完整对话历史
 * @param {{maxTokens: number, temperature: number}} options 生成参数
 * @returns {Promise<{id: string, content: string, promptTokens: number, completionTokens: number}>}
 */
function completeChat(messages, options) {
  const completion = completionQueue.then(async () => {
    session.setChatHistory(toChatHistory(messages));
    const content = await session.prompt(messages.at(-1).content, {
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      repeatPenalty: 1.1,
    });
    const promptText = messages.map(({ role, content: text }) => `${role}: ${text}`).join('\n');

    return {
      id: randomUUID(),
      content,
      promptTokens: model.tokenize(promptText).length,
      completionTokens: model.tokenize(content).length,
    };
  });

  completionQueue = completion.catch(() => {});
  return completion;
}

/**
 * OpenAI 兼容的聊天补全接口，负责校验参数、调用模型并格式化响应。
 */
app.post('/v1/chat/completions', async (request, response) => {
  const { messages, max_tokens: maxTokens = 200, temperature = 0.7 } = request.body || {};
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > 100 ||
    messages.some(
      (message) =>
        !message ||
        !['system', 'user', 'assistant'].includes(message.role) ||
        typeof message.content !== 'string' ||
        message.content.length > 20000,
    ) ||
    messages.at(-1)?.role !== 'user'
  ) {
    return response.status(400).json({
      error: {
        message: 'messages must contain 1-100 valid chat messages and end with a user message',
        type: 'invalid_request_error',
      },
    });
  }
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 1024) {
    return response.status(400).json({
      error: {
        message: 'max_tokens must be an integer between 1 and 1024',
        type: 'invalid_request_error',
      },
    });
  }
  if (typeof temperature !== 'number' || temperature < 0 || temperature > 2) {
    return response.status(400).json({
      error: { message: 'temperature must be between 0 and 2', type: 'invalid_request_error' },
    });
  }
  if (workerStatus !== 'ready') {
    return response.status(503).json({
      error: {
        message: workerStatus === 'loading' ? 'The local model is still loading' : 'The local model is unavailable',
        type: 'service_unavailable',
      },
    });
  }

  try {
    const result = await completeChat(messages, { maxTokens, temperature });
    response.json({
      id: `chatcmpl-${result.id}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'qwen0.5b',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: result.content },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: result.promptTokens,
        completion_tokens: result.completionTokens,
        total_tokens: result.promptTokens + result.completionTokens,
      },
    });
  } catch (error) {
    console.error('Model completion failed:', error);
    response.status(500).json({
      error: { message: 'The local model failed to generate a response', type: 'model_error' },
    });
  }
});

const server = app.listen(port, host, () => {
  console.log(`Express API listening at http://${host}:${port}`);
});

/**
 * 加载 llama.cpp 运行时、本地 GGUF 模型和聊天上下文，并更新服务状态。
 */
async function initializeModel() {
  try {
    const { getLlama, LlamaChatSession } = await import('node-llama-cpp');
    llama = await getLlama({ logLevel: 'error', maxThreads: 2 });
    model = await llama.loadModel({ modelPath, useMmap: true });
    context = await model.createContext({ contextSize: 1024, threads: 2 });
    session = new LlamaChatSession({ contextSequence: context.getSequence() });
    workerStatus = 'ready';
    console.log('本地模型加载完成');
  } catch (error) {
    workerStatus = 'failed';
    console.error('无法加载本地模型:', error);
  }
}

let isShuttingDown = false;

/**
 * 停止接收新请求并释放聊天上下文、模型及 llama.cpp 运行时资源。
 */
function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  server.close(async () => {
    session?.dispose();
    await context?.dispose();
    await model?.dispose();
    await llama?.dispose();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

void initializeModel();
