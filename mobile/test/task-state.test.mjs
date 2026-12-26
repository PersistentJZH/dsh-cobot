import assert from 'node:assert/strict'
import { test } from 'node:test'
import { phase } from '../src/task-state.ts'

test('task board and badge use the room phase even after the last project stops', () => {
  for (const status of ['complete', 'failed', 'active']) {
    const task = { status, roomId: 'bot' }
    for (const state of ['waiting', 'awaiting_user', 'report_failed']) {
      assert.equal(phase({ ...task, phase: state }), 0)
    }
    assert.equal(phase({ ...task, phase: 'summarizing' }), 1)
    assert.equal(phase({ ...task, phase: 'delivered' }), 3)
    assert.equal(phase({ ...task, phase: 'waiting', archived: true }), 4)
  }
})

test('follow-up items stay visible, with requests for input first', () => {
  assert.equal(phase({ status: 'complete', stage: 'proposed' }), 0)
  assert.equal(phase({ status: 'waiting', stage: 'following' }), 0)
  assert.equal(phase({ status: 'running', stage: 'following' }), 1)
  assert.equal(phase({ status: 'complete', stage: 'following' }), 2)
  assert.equal(phase({ status: 'cancelled', stage: 'following' }), 3)
  assert.equal(phase({ status: 'ended', stage: 'resolved' }), 3)
})
