# 本地 Llama Agent API（Node.js）

仓库地址：[git@github.com:Simingchen/llama_model_test.git](https://github.com/Simingchen/llama_model_test)

Express 服务通过 `node-llama-cpp`（原生 `llama.cpp` 绑定）直接运行本地 `qwen0.5b.gguf` 模型，不依赖 Python。

## 安装和启动

Download qwen model from remote repo before init app.


# 用 curl 直接从魔搭下载，不用装额外工具
curl -L -o qwen0.5b.gguf \
  "https://modelscope.cn/models/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/master/qwen2.5-0.5b-instruct-q4_k_m.gguf"


```bash
npm install
npm start
```

默认监听 `http://127.0.0.1:3000`。模型加载完成后即可接收对话请求，可通过 `GET /health` 检查状态。
启动服务后，在浏览器打开 `http://127.0.0.1:3000/` 即可使用内置的 Vue 对话页面。页面使用 CDN 加载 Vue 3，并通过同源 API 与服务通信；首次访问需要能够连接 CDN 获取 Vue。

需要 Node.js 20 或更高版本。安装 `node-llama-cpp` 时可能会下载或编译对应的原生运行时。可通过 `HOST` 和 `PORT` 修改监听地址和端口。浏览器前端跨域调用时，将前端来源加入 `CORS_ORIGIN`，多个来源用逗号分隔，例如：

```bash
CORS_ORIGIN=http://localhost:5173 npm start
```

## 客户端调用

### 检查模型状态

```bash
curl http://127.0.0.1:3000/health
```

模型加载完成时返回 HTTP `200` 和 `{"status":"ready"}`；加载中或加载失败时返回 HTTP `503`。

### 发送对话请求

请求地址：`POST http://127.0.0.1:3000/v1/chat/completions`

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "messages": [
      {"role": "user", "content": "你好"}
    ],
    "max_tokens": 200,
    "temperature": 0.7
  }'
```

浏览器或 Node.js 客户端可以使用内置的 `fetch`：

```js
const response = await fetch('http://127.0.0.1:3000/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    messages: [
      { role: 'system', content: '你是一个友好的助手。' },
      { role: 'user', content: '用一句话介绍自己。' },
    ],
    max_tokens: 200,
    temperature: 0.7,
  }),
});

if (!response.ok) {
  throw new Error(`请求失败 (${response.status}): ${await response.text()}`);
}

const data = await response.json();
console.log(data.choices[0].message.content);
```

`messages` 必须是 1-100 条消息，每条的 `role` 为 `system`、`user` 或 `assistant`，`content` 为字符串；最后一条必须是 `user` 消息。每次请求都要携带当前对话历史。成功响应采用 OpenAI Chat Completions 格式，回复文本位于 `choices[0].message.content`。

`max_tokens` 可选，范围为 1-1024，默认 `200`；`temperature` 可选，范围为 0-2，默认 `0.7`。参数无效时返回 HTTP `400`，模型尚不可用时返回 HTTP `503`，推理失败时返回 HTTP `500`。

- **`max_tokens`**：限制模型本次回复最多生成的 token 数。Token 是模型处理文本的基本单位，不等同于字数或字符数；值越大，允许生成的回复越长，也可能增加生成时间。
- **`temperature`**：控制回复生成的随机程度。值较低时回答通常更稳定、保守；值较高时表达可能更多样，但也更不稳定。`0` 表示尽可能确定性的生成。

默认只允许本机访问。若需从局域网其他设备调用，可设置 `HOST=0.0.0.0` 并使用运行服务设备的局域网 IP；服务当前没有身份验证，不建议直接暴露到公网。
