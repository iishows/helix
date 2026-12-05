import { expect, test } from 'bun:test'
import { TurnQueue } from './turnQueue.js'

test('positions queued turns and reports position/ahead', () => {
  const q = new TurnQueue<string>()
  expect(q.enqueue('a', {}, 'm1')).toEqual({ position: 1, ahead: 0 })
  expect(q.enqueue('b', {}, 'm2')).toEqual({ position: 2, ahead: 1 })
  expect(q.size).toBe(2)
})

test('a repeat message for the same session replaces in place, keeping its slot', () => {
  const q = new TurnQueue<string>()
  q.enqueue('a', {}, 'first')
  q.enqueue('b', {}, 'other')
  // Re-send for 'a' should stay at position 1, not jump behind 'b'.
  expect(q.enqueue('a', {}, 'second')).toEqual({ position: 1, ahead: 0 })
  expect(q.sessionIds()).toEqual(['a', 'b'])
  // The latest message wins.
  expect(q.peek()?.message).toBe('second')
})

test('dequeue is FIFO and drops the session mapping', () => {
  const q = new TurnQueue<string>()
  q.enqueue('a', {}, 'm1')
  q.enqueue('b', {}, 'm2')
  expect(q.dequeue()?.sessionId).toBe('a')
  expect(q.has('a')).toBe(false)
  expect(q.has('b')).toBe(true)
  expect(q.dequeue()?.sessionId).toBe('b')
  expect(q.dequeue()).toBeNull()
})

test('remove by session and snapshotPositions reflect the current order', () => {
  const q = new TurnQueue<string>()
  q.enqueue('a', {}, 'm1')
  q.enqueue('b', {}, 'm2')
  q.enqueue('c', {}, 'm3')
  expect(q.remove('b')).toBe(true)
  expect(q.remove('b')).toBe(false)
  expect(q.snapshotPositions()).toEqual([
    { sessionId: 'a', position: 1, ahead: 0 },
    { sessionId: 'c', position: 2, ahead: 1 },
  ])
})
