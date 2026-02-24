import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../shared/types';
import { GeminiClient } from './gemini-client';
import type { ToolDefinition } from './client';

const getGenerativeModelMock = vi.fn();
const generateContentStreamMock = vi.fn();
const generateContentMock = vi.fn();

vi.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: vi.fn(class {
    getGenerativeModel = getGenerativeModelMock;
  }),
}));

function makeAsyncStream(items: any[]): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

const TOOLS: ToolDefinition[] = [
  {
    name: 'browser_navigate',
    description: 'Navigate browser',
    input_schema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  },
];

const MSGS: Message[] = [
  {
    id: 'm1',
    role: 'user',
    content: 'navigate to yahoo.com',
    createdAt: new Date().toISOString(),
  },
];

describe('GeminiClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getGenerativeModelMock.mockReturnValue({
      generateContentStream: generateContentStreamMock,
      generateContent: generateContentMock,
    });
  });

  it('uses forced tool-calling mode on first-pass tool intents', async () => {
    generateContentStreamMock.mockResolvedValue({
      stream: makeAsyncStream([
        { candidates: [{ content: { parts: [{ functionCall: { name: 'browser_navigate', args: { url: 'https://yahoo.com' } } }] } }] },
      ]),
      response: Promise.resolve({
        candidates: [{ content: { parts: [] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      }),
    });

    const client = new GeminiClient('test-key', 'gemini-2.5-flash');
    await client.chat(MSGS, TOOLS, 'system', undefined, { forceToolUse: true, maxTokens: 1024 });

    const req = generateContentStreamMock.mock.calls[0][0];
    expect(req.toolConfig.functionCallingConfig.mode).toBe('ANY');
    expect(req.toolConfig.functionCallingConfig.allowedFunctionNames).toContain('browser_navigate');
  });

  it('preserves streamed tool calls across chunks in final response', async () => {
    generateContentStreamMock.mockResolvedValue({
      stream: makeAsyncStream([
        { candidates: [{ content: { parts: [{ functionCall: { name: 'browser_navigate', args: { url: 'https://yahoo.com' } } }] } }] },
        { candidates: [{ content: { parts: [{ text: 'Done.' }] } }] },
      ]),
      response: Promise.resolve({
        candidates: [{ content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 30 },
      }),
    });

    const onToolUse = vi.fn();
    const client = new GeminiClient('test-key', 'gemini-2.5-flash');
    const res = await client.chat(MSGS, TOOLS, 'system', undefined, { onToolUse });

    expect(onToolUse).toHaveBeenCalledTimes(1);
    expect(res.stopReason).toBe('tool_use');
    expect(res.content.some((c: any) => c.type === 'tool_use' && c.name === 'browser_navigate')).toBe(true);
  });

  it('retries with minimized schemas when Gemini rejects schema complexity', async () => {
    const schemaErr = new Error('constraint that has too many states for serving');
    generateContentStreamMock
      .mockRejectedValueOnce(schemaErr)
      .mockResolvedValueOnce({
        stream: makeAsyncStream([{ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]),
        response: Promise.resolve({
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
        }),
      });

    const client = new GeminiClient('test-key', 'gemini-2.5-flash');
    const res = await client.chat(MSGS, TOOLS, 'system');
    expect(res.content.some((c: any) => c.type === 'text')).toBe(true);
    expect(generateContentStreamMock).toHaveBeenCalledTimes(2);

    const firstConfig = getGenerativeModelMock.mock.calls[0][0];
    const secondConfig = getGenerativeModelMock.mock.calls[1][0];
    const firstSchema = firstConfig.tools[0].functionDeclarations[0].parameters;
    const secondSchema = secondConfig.tools[0].functionDeclarations[0].parameters;
    expect(JSON.stringify(secondSchema).length).toBeLessThanOrEqual(JSON.stringify(firstSchema).length);
  });

  it('compacts tool descriptions after first prompt frame reuse', async () => {
    generateContentStreamMock.mockResolvedValue({
      stream: makeAsyncStream([{ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]),
      response: Promise.resolve({
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      }),
    });

    const client = new GeminiClient('test-key', 'gemini-2.5-flash');
    await client.chat(MSGS, TOOLS, 'system');
    await client.chat(MSGS, TOOLS, 'system');

    const firstCfg = getGenerativeModelMock.mock.calls[0][0];
    const secondCfg = getGenerativeModelMock.mock.calls[1][0];
    const firstDesc = String(firstCfg.tools[0].functionDeclarations[0].description || '');
    const secondDesc = String(secondCfg.tools[0].functionDeclarations[0].description || '');
    expect(secondDesc.length).toBeLessThanOrEqual(firstDesc.length);
  });

  it('keeps only the most recent tool-result image in Gemini context', async () => {
    generateContentStreamMock.mockResolvedValue({
      stream: makeAsyncStream([{ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]),
      response: Promise.resolve({
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      }),
    });

    const messages: Message[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: JSON.stringify([{ type: 'tool_use', id: 't1', name: 'browser_screenshot', input: {} }]),
        createdAt: new Date().toISOString(),
      },
      {
        id: 'u1',
        role: 'user',
        content: JSON.stringify([{
          type: 'tool_result',
          tool_use_id: 't1',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
            { type: 'text', text: 'older image' },
          ],
        }]),
        createdAt: new Date().toISOString(),
      },
      {
        id: 'a2',
        role: 'assistant',
        content: JSON.stringify([{ type: 'tool_use', id: 't2', name: 'browser_screenshot', input: {} }]),
        createdAt: new Date().toISOString(),
      },
      {
        id: 'u2',
        role: 'user',
        content: JSON.stringify([{
          type: 'tool_result',
          tool_use_id: 't2',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
            { type: 'text', text: 'latest image' },
          ],
        }]),
        createdAt: new Date().toISOString(),
      },
    ];

    const client = new GeminiClient('test-key', 'gemini-2.5-flash');
    await client.chat(messages, TOOLS, 'system');

    const req = generateContentStreamMock.mock.calls[0][0];
    const inlineDataCount = (req.contents || [])
      .flatMap((c: any) => c.parts || [])
      .filter((p: any) => p && p.inlineData)
      .length;
    expect(inlineDataCount).toBe(1);
  });
});
