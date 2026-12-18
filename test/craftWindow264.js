const { EventEmitter } = require('node:events')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const inject = require('../lib/plugins/craft')

const recipe = { requiresTable: true, ingredients: [{ id: 1 }], result: { id: 2, count: 1 } }

function tableWindow () {
  return {
    id: 7,
    type: 'minecraft:crafting',
    selectedItem: null,
    slots: [{ type: 2 }],
    findInventoryItem: () => ({ slot: 15 }),
    updateSlot () {}
  }
}

function testRelease (name, run) {
  for (const version of ['26.4', '26.4.1']) {
    test(version + ' ' + name, { timeout: 6000 }, () => run(version))
  }
}

function fixture (version) {
  const calls = { open: [], close: [], click: [], take: [] }
  const bot = Object.assign(new EventEmitter(), {
    version,
    registry: require('prismarine-registry')(version),
    activateBlock (table) { calls.open.push(table) },
    closeWindow (window) {
      assert.equal(window, this.currentWindow)
      calls.close.push(window)
      this.currentWindow = null
    },
    async clickWindow (slot, button, mode, window) { calls.click.push(window) },
    async putSelectedItemRange () {},
    async putAway (slot, window) { calls.take.push(window) }
  })
  inject(bot)
  function open (window) {
    bot.currentWindow = window
    bot.emit('windowOpen', window)
  }
  return { bot, calls, open }
}

testRelease('cancel during table open closes exactly the returned table without clicking', async version => {
  const { bot, calls, open } = fixture(version)
  const result = bot.craft(recipe, 1, {})
  bot.cancelCraft()
  const window = tableWindow()
  open(window)
  await assert.rejects(result, /craft cancelled/)
  assert.deepEqual(calls.close, [window])
  assert.equal(bot.currentWindow, null)
  assert.equal(calls.click.length, 0)
})

testRelease('cancelled cleanup leaves a replacement object with the same window id open', async version => {
  const { bot, calls, open } = fixture(version)
  const result = bot.craft(recipe, 1, {})
  bot.cancelCraft()
  open(tableWindow())
  const replacement = tableWindow()
  bot.currentWindow = replacement
  await assert.rejects(result, /craft cancelled/)
  assert.equal(calls.close.length, 0)
  assert.equal(bot.currentWindow, replacement)
  assert.equal(calls.click.length, 0)
})

testRelease('a replacement craft receives its own table response and completes on that window', async version => {
  const { bot, calls, open } = fixture(version)
  const first = { x: 1 }
  const next = { x: 2 }
  const failed = assert.rejects(bot.craft(recipe, 1, first), /craft cancelled/)
  bot.cancelCraft()
  const result = bot.craft(recipe, 1, next)
  const firstWindow = tableWindow()
  const nextWindow = tableWindow()
  const openedBeforeReply = calls.open.slice()
  open(firstWindow)
  await failed
  open(nextWindow)
  await result
  assert.deepEqual(openedBeforeReply, [first])
  assert.deepEqual(calls.open, [first, next])
  assert.equal(calls.close.length, 2)
  assert.equal(calls.close[0], firstWindow)
  assert.equal(calls.close[1], nextWindow)
  assert.ok(calls.click.length > 0 && calls.click.every(window => window === nextWindow))
  assert.equal(calls.take.length, 1)
  assert.equal(calls.take[0], nextWindow)
})

testRelease('cancelled table open leaves an unrelated chest alone', async version => {
  const { bot, calls, open } = fixture(version)
  const result = assert.rejects(bot.craft(recipe, 1, {}), /craft cancelled/)
  bot.cancelCraft()
  const chest = { id: 7, type: 'minecraft:generic_9x3' }
  open(chest)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bot.currentWindow, chest)
  const window = tableWindow()
  open(window)
  await result
  assert.deepEqual(calls.close, [window])
})

for (const event of ['death', 'respawn', 'end']) {
  testRelease('a table reply after ' + event + ' cannot close a new window', async version => {
    const { bot, calls, open } = fixture(version)
    const old = assert.rejects(bot.craft(recipe, 1, {}), /craft cancelled/)
    bot.cancelCraft()
    const queued = assert.rejects(bot.craft(recipe, 1, {}), /craft cancelled/)
    bot.emit(event)
    const freshWindow = tableWindow()
    open(freshWindow)
    await Promise.all([old, queued])
    assert.equal(bot.currentWindow, freshWindow)
    assert.equal(calls.close.length, 0)
    assert.equal(calls.click.length, 0)
    assert.equal(calls.open.length, 1)
  })
}
