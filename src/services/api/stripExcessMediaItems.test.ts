import { describe, expect, test } from 'bun:test'
import type { AssistantMessage, UserMessage } from '../../types/message.js'
import { createUserMessage } from '../../utils/messages.js'
import { stripExcessMediaItems } from './claude.js'

// Helper: a user message whose top-level content is a single image block.
function imageMessage(): UserMessage {
  return createUserMessage({
    content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
  }) as UserMessage
}

// Helper: a user message carrying a tool_result whose content nests an image.
function toolResultImageMessage(id: string): UserMessage {
  return createUserMessage({
    content: [
      {
        type: 'tool_result',
        tool_use_id: id,
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } }],
      },
    ],
  }) as UserMessage
}

function mediaCount(messages: (UserMessage | AssistantMessage)[]): number {
  let n = 0
  for (const msg of messages) {
    const content = msg.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type === 'image' || block.type === 'document') n++
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const nested of block.content) {
          if (nested.type === 'image' || nested.type === 'document') n++
        }
      }
    }
  }
  return n
}

function placeholderCount(messages: (UserMessage | AssistantMessage)[]): number {
  let n = 0
  for (const msg of messages) {
    const content = msg.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type === 'text' && (block.text === '[image]' || block.text === '[document]')) n++
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const nested of block.content) {
          if (nested.type === 'text' && (nested.text === '[image]' || nested.text === '[document]')) n++
        }
      }
    }
  }
  return n
}

describe('stripExcessMediaItems', () => {
  test('returns the same array when media is within the limit', () => {
    const input = [imageMessage(), imageMessage()]
    expect(stripExcessMediaItems(input, 4)).toBe(input)
  })

  test('keeps the newest N media and replaces older ones with placeholders', () => {
    // 5 images, limit 2 -> 2 kept, 3 replaced (never deleted).
    const input = [imageMessage(), imageMessage(), imageMessage(), imageMessage(), imageMessage()]
    const out = stripExcessMediaItems(input, 2)
    expect(mediaCount(out)).toBe(2)
    expect(placeholderCount(out)).toBe(3)
    // Message count is preserved — placeholders keep every message valid.
    expect(out.length).toBe(input.length)
    // The two newest (last two) keep their base64.
    expect((out[3]!.message.content as any)[0].type).toBe('image')
    expect((out[4]!.message.content as any)[0].type).toBe('image')
    // The oldest is now a text placeholder.
    expect((out[0]!.message.content as any)[0]).toEqual({ type: 'text', text: '[image]' })
  })

  test('placeholders images nested inside tool_result content', () => {
    const input = [
      toolResultImageMessage('a'),
      toolResultImageMessage('b'),
      toolResultImageMessage('c'),
    ]
    const out = stripExcessMediaItems(input, 1)
    expect(mediaCount(out)).toBe(1)
    expect(placeholderCount(out)).toBe(2)
    // The newest tool_result keeps its image block.
    const newest = (out[2]!.message.content as any)[0].content[0]
    expect(newest.type).toBe('image')
    // An older one is a text placeholder inside the same tool_result structure.
    const oldestBlock = (out[0]!.message.content as any)[0]
    expect(oldestBlock.type).toBe('tool_result')
    expect(oldestBlock.content[0]).toEqual({ type: 'text', text: '[image]' })
  })

  test('counts media across top-level and nested blocks together', () => {
    // 1 top-level image + 2 nested = 3 media, limit 1 -> keep newest overall.
    const input = [imageMessage(), toolResultImageMessage('x'), toolResultImageMessage('y')]
    const out = stripExcessMediaItems(input, 1)
    expect(mediaCount(out)).toBe(1)
    expect(placeholderCount(out)).toBe(2)
  })

  test('does not mutate the input array', () => {
    const input = [imageMessage(), imageMessage(), imageMessage()]
    const snapshot = mediaCount(input)
    stripExcessMediaItems(input, 1)
    expect(mediaCount(input)).toBe(snapshot)
  })
})
