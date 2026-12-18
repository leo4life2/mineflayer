const assert = require('assert')
const { is264Release } = require('../version')
const { Vec3 } = require('vec3')
const conv = require('../conversions')
const playerAction = require('../player_action')
const { once, sleep, createDoneTask, createTask, withTimeout } = require('../promise_utils')

module.exports = inject

// ms to wait before clicking on a tool so the server can send the new
// damage information
const DIG_CLICK_TIMEOUT = 500
// The number of milliseconds to wait for the server to respond with consume completion.
// This number is larger than the eat time of 1.61 seconds to account for latency and low tps.
// The eat time comes from https://minecraft.wiki/w/Food#Usage
const CONSUME_TIMEOUT = 2500
// milliseconds to wait for the server to respond to a window click transaction
const WINDOW_TIMEOUT = 5000
// 1.17+ has no transaction acks: after each click, wait for the server's
// response burst for that window to END (quiet gap) before the next click.
// Waiting for the FIRST packet is not enough — under concurrent traffic
// (pickups mid-craft) in-flight noise "pays for" the next click instantly
// and the burst outruns the server again (soak-proven 2026-07-25).
const CLICK_QUIET_MS = 60 // > 1 server tick of silence = burst is over
const CLICK_SETTLE_CAP_MS = 750 // never stall one click longer than this

const ALWAYS_CONSUMABLES = [
  'potion',
  'milk_bucket',
  'enchanted_golden_apple',
  'golden_apple'
]

function inject (bot, { hideErrors }) {
  const Item = require('prismarine-item')(bot.registry)
  const windows = require('prismarine-windows')(bot.version)

  let eatingTask = createDoneTask()
  let sequence = 0

  let nextActionNumber = 0 // < 1.17
  // Server-side, EVERY container menu has its own stateId counter (a fresh
  // menu restarts near 1); window_click must echo the last stateId the server
  // broadcast FOR THE MENU BEING CLICKED. A single global cache is poisoned
  // by every unsolicited player-inventory update (pickups, offhand refresh,
  // durability) while a container is open, which makes every click stale ->
  // the server answers each one with a full-state resync (the "resync storm"
  // behind the crafting/window desync class). Wire-proven on Paper 1.21.1
  // (tools/desync-rig, 2026-07-25). Track stateIds per windowId instead.
  const stateIds = new Map() // windowId -> last stateId broadcast for that menu
  // set_slot windowId -1 (cursor) / -2 (direct inventory write) arrive from
  // the server's ACTIVE-menu synchronizer; some protocol layers hand them to
  // us as unsigned bytes (255/254).
  const normWindowId = (id) => (id > 127 && id < 256 ? id - 256 : id)
  const stateIdFor = (windowId) => stateIds.get(windowId) ?? 0
  if (bot.supportFeature('stateIdUsed')) {
    const listener = packet => {
      if (typeof packet.stateId !== 'number') return
      const wid = normWindowId(packet.windowId)
      if (wid === -1 || wid === -2) {
        // active-menu synchronizer channels: the stateId belongs to whichever
        // menu the server is currently syncing (open container, else inventory)
        stateIds.set((bot.currentWindow || bot.inventory).id, packet.stateId)
      } else {
        stateIds.set(wid, packet.stateId)
      }
    }
    bot._client.on('window_items', listener)
    bot._client.on('set_slot', listener)
    // a fresh menu starts a fresh counter server-side
    bot._client.on('open_window', packet => { stateIds.delete(packet.windowId) })
    bot._client.on('open_horse_window', packet => { stateIds.delete(packet.windowId) })
  }
  const windowClickQueue = []
  // The last window we closed client-side. The server applies our
  // close_window on a later tick and keeps syncing slots through the old
  // windowId until then — those trailing packets still describe the player
  // inventory (routed through the window's inventory region).
  let lastClosedWindow = null

  // 0-8, null = uninitialized
  // which quick bar slot is selected
  bot.quickBarSlot = null
  bot.inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  bot.currentWindow = null
  bot.usingHeldItem = false

  Object.defineProperty(bot, 'heldItem', {
    get: function () {
      return bot.inventory.slots[bot.QUICK_BAR_START + bot.quickBarSlot]
    }
  })

  bot.on('spawn', () => {
    Object.defineProperty(bot.entity, 'equipment', {
      get: bot.supportFeature('doesntHaveOffHandSlot')
        ? function () {
          return [bot.heldItem, bot.inventory.slots[8], bot.inventory.slots[7],
            bot.inventory.slots[6], bot.inventory.slots[5]]
        }
        : function () {
          return [bot.heldItem, bot.inventory.slots[45], bot.inventory.slots[8],
            bot.inventory.slots[7], bot.inventory.slots[6], bot.inventory.slots[5]]
        }
    })
  })

  bot._client.on('entity_status', (packet) => {
    if (packet.entityId === bot.entity.id && packet.entityStatus === 9 && !eatingTask.done) {
      eatingTask.finish()
    }
    bot.usingHeldItem = false
  })

  let previousHeldItem = null
  bot.on('heldItemChanged', (heldItem) => {
    // we only disable the item if the item type or count changes
    if (
      heldItem?.type === previousHeldItem?.type && heldItem?.count === previousHeldItem?.count
    ) {
      previousHeldItem = heldItem
      return
    }
    if (!eatingTask.done) {
      eatingTask.finish()
    }
    bot.usingHeldItem = false
  })

  bot._client.on('set_cooldown', (packet) => {
    if (bot.heldItem && bot.heldItem.type !== packet.itemID) return
    if (!eatingTask.done) {
      eatingTask.finish()
    }
    bot.usingHeldItem = false
  })

  async function consume () {
    if (!eatingTask.done) {
      eatingTask.cancel(new Error('Consuming cancelled due to calling bot.consume() again'))
    }

    if (bot.game.gameMode !== 'creative' && !ALWAYS_CONSUMABLES.includes(bot.heldItem.name) && bot.food === 20) {
      throw new Error('Food is full')
    }

    eatingTask = createTask()

    activateItem()

    await withTimeout(eatingTask.promise, CONSUME_TIMEOUT)
  }

  function activateItem (offHand = false) {
    bot.usingHeldItem = true
    sequence++

    if (bot.supportFeature('useItemWithBlockPlace')) {
      bot._client.write('block_place', {
        location: new Vec3(-1, 255, -1),
        direction: -1,
        heldItem: Item.toNotch(bot.heldItem),
        cursorX: -1,
        cursorY: -1,
        cursorZ: -1
      })
    } else if (bot.supportFeature('useItemWithOwnPacket')) {
      // Rotation MUST carry the bot's real look (protocol degrees:
      // x = yaw, y = pitch, negative pitch = up). A hardcoded {0,0} makes the
      // server SNAP the player rotation to yaw=0/pitch=0 on every item use —
      // rig-proven on Paper 1.21.1 (bow-25694 probes, 2026-07-24): drawn bows
      // fired due south regardless of aim, shields/food yanked the server-side
      // look the same way. A use_item with populated rotation aims correctly
      // with zero look packets (probe1d EXP-e/e2: {"x":-90,"y":0} ->
      // server Rotation [-90.0f,0.0f], arrow heading -90.52).
      // Versions whose use_item schema lacks the rotation field ignore the
      // extra param (protodef drops unknown fields) — safe across versions.
      bot._client.write('use_item', {
        hand: offHand ? 1 : 0,
        sequence,
        rotation: {
          x: Math.fround(conv.toNotchianYaw(bot.entity?.yaw ?? 0)),
          y: Math.fround(conv.toNotchianPitch(bot.entity?.pitch ?? 0))
        }
      })
    }
  }

  function deactivateItem () {
    const body = {
      status: playerAction(bot.registry).RELEASE_USE_ITEM,
      location: new Vec3(0, 0, 0),
      face: 5
    }

    if (bot.supportFeature('useItemWithOwnPacket')) {
      body.face = 0
      body.sequence = 0
    }

    bot._client.write('block_dig', body)

    bot.usingHeldItem = false
  }

  async function putSelectedItemRange (start, end, window, slot) {
    // put the selected item back indow the slot range in window

    // try to put it in an item that already exists and just increase
    // the count.

    while (window.selectedItem) {
      const item = window.findItemRange(start, end, window.selectedItem.type, window.selectedItem.metadata, true, window.selectedItem.nbt)

      if (item && item.stackSize !== item.count) { // something to join with
        await clickWindow(item.slot, 0, 0, window)
      } else { // nothing to join with
        const emptySlot = window.firstEmptySlotRange(start, end)
        if (emptySlot === null) { // no room left
          if (slot === null) { // no room => drop it
            await tossLeftover()
          } else { // if there is still some leftover and slot is not null, click slot
            await clickWindow(slot, 0, 0, window)
            await tossLeftover()
          }
        } else {
          await clickWindow(emptySlot, 0, 0, window)
        }
      }
    }

    async function tossLeftover () {
      if (window.selectedItem) {
        await clickWindow(-999, 0, 0, window)
      }
    }
  }

  async function activateBlock (block, direction, cursorPos) {
    direction = direction ?? new Vec3(0, 1, 0)
    const directionNum = vectorToDirection(direction) // The packet needs a number as the direction
    cursorPos = cursorPos ?? new Vec3(0.5, 0.5, 0.5)
    // TODO: tell the server that we are not sneaking while doing this
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), false)
    // place block message
    // TODO: logic below can likely be simplified
    if (bot.supportFeature('blockPlaceHasHeldItem')) {
      bot._client.write('block_place', {
        location: block.position,
        direction: directionNum,
        heldItem: Item.toNotch(bot.heldItem),
        cursorX: cursorPos.scaled(16).x,
        cursorY: cursorPos.scaled(16).y,
        cursorZ: cursorPos.scaled(16).z
      })
    } else if (bot.supportFeature('blockPlaceHasHandAndIntCursor')) {
      bot._client.write('block_place', {
        location: block.position,
        direction: directionNum,
        hand: 0,
        cursorX: cursorPos.scaled(16).x,
        cursorY: cursorPos.scaled(16).y,
        cursorZ: cursorPos.scaled(16).z
      })
    } else if (bot.supportFeature('blockPlaceHasHandAndFloatCursor')) {
      bot._client.write('block_place', {
        location: block.position,
        direction: directionNum,
        hand: 0,
        cursorX: cursorPos.x,
        cursorY: cursorPos.y,
        cursorZ: cursorPos.z
      })
    } else if (bot.supportFeature('blockPlaceHasInsideBlock')) {
      bot._client.write('block_place', {
        location: block.position,
        direction: directionNum,
        hand: 0,
        cursorX: cursorPos.x,
        cursorY: cursorPos.y,
        cursorZ: cursorPos.z,
        insideBlock: false,
        sequence: 0, // 1.19.0+
        worldBorderHit: false // 1.21.3+
      })
    }

    // swing arm animation
    bot.swingArm()
  }

  async function activateEntity (entity) {
    // TODO: tell the server that we are not sneaking while doing this
    await bot.lookAt(entity.position.offset(0, 1, 0), false)
    bot._client.write('use_entity', {
      target: entity.id,
      mouse: 0, // interact with entity
      sneaking: false,
      hand: 0, // interact with the main hand
      location: new Vec3(0, 0, 0)
    })
  }

  async function activateEntityAt (entity, position) {
    // TODO: tell the server that we are not sneaking while doing this
    await bot.lookAt(position, false)
    bot._client.write('use_entity', {
      target: entity.id,
      mouse: 2, // interact with entity at
      sneaking: false,
      hand: 0, // interact with the main hand
      x: position.x - entity.position.x,
      y: position.y - entity.position.y,
      z: position.z - entity.position.z,
      location: position.subtract(entity.position)
    })
  }

  async function transfer (options) {
    const window = options.window || bot.currentWindow || bot.inventory
    const itemType = options.itemType
    const metadata = options.metadata
    const nbt = options.nbt
    let count = (options.count === undefined || options.count === null) ? 1 : options.count
    let firstSourceSlot = null

    // ranges
    const sourceStart = options.sourceStart
    const destStart = options.destStart
    assert.notStrictEqual(sourceStart, null)
    assert.notStrictEqual(destStart, null)
    const sourceEnd = options.sourceEnd === null ? sourceStart + 1 : options.sourceEnd
    const destEnd = options.destEnd === null ? destStart + 1 : options.destEnd

    await transferOne()

    async function transferOne () {
      if (count === 0) {
        await putSelectedItemRange(sourceStart, sourceEnd, window, firstSourceSlot)
        return
      }
      if (!window.selectedItem || window.selectedItem.type !== itemType ||
        (metadata != null && window.selectedItem.metadata !== metadata) ||
        (nbt != null && window.selectedItem.nbt !== nbt)) {
        // we are not holding the item we need. click it.
        const sourceItem = window.findItemRange(sourceStart, sourceEnd, itemType, metadata, false, nbt)
        // The registry entry is only needed to name the item in the error
        // below. On a modded server the static registry doesn't know modded
        // ids, but the transfer itself works purely on the numeric id — a
        // hard assert here broke toss/deposit/putFuel for every modded stack.
        const mcDataEntry = bot.registry.itemsArray.find(x => x.id === itemType)
        const itemTypeName = mcDataEntry ? mcDataEntry.name : `item id ${itemType}`
        if (!sourceItem) throw new Error(`Can't find ${itemTypeName} in slots [${sourceStart} - ${sourceEnd}], (item id: ${itemType})`)
        if (firstSourceSlot === null) firstSourceSlot = sourceItem.slot
        // number of item that can be moved from that slot
        await clickWindow(sourceItem.slot, 0, 0, window)
      }
      await clickDest()

      async function clickDest () {
        assert.notStrictEqual(window.selectedItem.type, null)
        assert.notStrictEqual(window.selectedItem.metadata, null)
        let destItem
        let destSlot
        // special case for tossing
        if (destStart === -999) {
          destSlot = -999
        } else {
          // find a non full item that we can drop into
          destItem = window.findItemRange(destStart, destEnd,
            window.selectedItem.type, window.selectedItem.metadata, true, nbt)
          // if that didn't work find an empty slot to drop into
          destSlot = destItem
            ? destItem.slot
            : window.firstEmptySlotRange(destStart, destEnd)
          // if that didn't work, give up
          if (destSlot === null) {
            throw new Error('destination full')
          }
        }
        // move the maximum number of item that can be moved.
        // A left click at -999 tosses the ENTIRE held stack — that is window
        // mechanics, independent of stackSize. The stackSize math only
        // applies to real dest slots; prismarine's stackSize is a static-data
        // guess that is wrong (1) for modded items, and using it here made a
        // partial toss left-click a whole modded stack onto the ground and
        // then error out hunting for the remainder.
        const destSlotCount = destItem && destItem.count ? destItem.count : 0
        const movedItems = destSlot === -999
          ? window.selectedItem.count
          : Math.min(window.selectedItem.stackSize - destSlotCount, window.selectedItem.count)
        const target = destSlotCount + count
        const half = Math.floor(Math.min(destSlotCount + window.selectedItem.count, window.selectedItem.stackSize) / 2)
        // if the number of item the left click moves is less than the number of item we want to move
        // several at the same time (left click)
        if (movedItems <= count) {
          await clickWindow(destSlot, 0, 0, window)
          // update the number of item we want to move (count)
          count -= movedItems
          await transferOne()
        } else if (destSlot !== -999 && half <= target && 3 + target - half < count) {
          // A right click on a stack with an empty cursor takes the larger half.
          await clickWindow(destSlot, 0, 0, window)
          if (window.selectedItem) await putSelectedItemRange(sourceStart, sourceEnd, window, firstSourceSlot)
          await clickWindow(destSlot, 1, 0, window)
          for (let missing = target - half; missing > 0; missing--) {
            await clickWindow(destSlot, 1, 0, window)
          }
          count = 0
          await transferOne()
        } else {
          // one by one (right click)
          await clickWindow(destSlot, 1, 0, window)
          count -= 1
          await transferOne()
        }
      }
    }
  }

  function extendWindow (window) {
    window.close = () => {
      const closed = closeWindow(window)
      window.emit('close')
      return closed
    }

    window.withdraw = async (itemType, metadata, count, nbt) => {
      if (bot.inventory.emptySlotCount() === 0) {
        throw new Error('Unable to withdraw, Bot inventory is full.')
      }
      const options = {
        window,
        itemType,
        metadata,
        count,
        nbt,
        sourceStart: 0,
        sourceEnd: window.inventoryStart,
        destStart: window.inventoryStart,
        destEnd: window.inventoryEnd
      }
      await transfer(options)
    }
    window.deposit = async (itemType, metadata, count, nbt) => {
      const options = {
        window,
        itemType,
        metadata,
        count,
        nbt,
        sourceStart: window.inventoryStart,
        sourceEnd: window.inventoryEnd,
        destStart: 0,
        destEnd: window.inventoryStart
      }
      await transfer(options)
    }
  }

  async function openBlock (block, direction, cursorPos) {
    bot.activateBlock(block, direction, cursorPos)
    const [window] = await once(bot, 'windowOpen')
    extendWindow(window)
    return window
  }

  async function openEntity (entity) {
    bot.activateEntity(entity)
    const [window] = await once(bot, 'windowOpen')
    extendWindow(window)
    return window
  }

  function createActionNumber () {
    nextActionNumber = nextActionNumber === 32767 ? 1 : nextActionNumber + 1
    return nextActionNumber
  }

  function updateHeldItem () {
    bot.emit('heldItemChanged', bot.heldItem)
  }

  // Pre-1.17 servers keep the player inventory's slot bookkeeping from before
  // the container opened until their next tick or an accepted click on it;
  // until then a change to a slot the container touched (e.g. by /clear) is
  // never sent. A rejected click already carries the full inventory, so the
  // sync click's outcome is not an error.
  function closeWindow (window) {
    bot._client.write('close_window', {
      windowId: window.id
    })
    copyInventory(window)
    if (window.id !== 0) stateIds.delete(window.id)
    lastClosedWindow = window
    bot.currentWindow = null
    bot.emit('windowClose', window)
    if (bot.supportFeature('stateIdUsed')) return Promise.resolve()
    return clickWindow(-999, 0, 0).catch(() => {})
  }

  // Personal 2x2 craft-grid reconcile (F21 craft_result_desync). The player's
  // InventoryMenu craft grid (window 0: result slot 0 + grid slots 1-4) lives
  // SERVER-side and persists for the whole session — an abandoned or corrupted
  // click sequence parks ingredients there invisibly (no resync channel ever
  // volunteers those slots), after which every shapeless craft mismatches, the
  // server pins result slot 0 to null, and retries swap whole cursor stacks
  // into the occupied grid (the material black hole; mission run-11's 42
  // consecutive plank failures). A vanilla client sends close_window(0) every
  // time the E-screen closes; sending it here makes the server return grid and
  // cursor contents to the inventory (vanilla InventoryMenu.removed →
  // placeItemBackInInventory), with corrections arriving on the -2/-1 channels
  // handled below — wire-proven heal (lane F21 s7d: RCON-verified item return,
  // next craft passes in 305ms).
  // Local model: after the close, the server's grid and cursor are GUARANTEED
  // empty — mirror exactly that (slots 0-4 + cursor; armor 5-8 untouched),
  // then wait for the returned-item burst to settle so callers count materials
  // on truth, not on the pre-return deficit.
  // Never valid while a container window is open: the server closes the ACTIVE
  // menu regardless of the id in a serverbound close packet, so this would
  // silently close the container server-side and desync it client-side.
  async function reconcileCraftingGrid () {
    if (bot.currentWindow) return false
    bot._client.write('close_window', { windowId: 0 })
    for (let i = 0; i <= 4; i++) {
      if (bot.inventory.slots[i]) bot.inventory.updateSlot(i, null)
    }
    if (bot.inventory.selectedItem) bot.inventory.selectedItem = null
    updateHeldItem()
    await waitForClickSettle(bot.inventory)
    return true
  }

  function copyInventory (window) {
    // (F45 halfopen-wipe) Never copy from a window the server never populated:
    // between the open_window packet (currentWindow set) and its window_items
    // (slots filled) every slot is null — copying that copies 36 nulls over
    // the whole client inventory model. Live trigger: openWindowWithRetry's
    // windowOpen-timeout path force-closes exactly such a half-open window
    // (rig C3: total self-model wipe, picks/planks/cobble all count 0 while
    // the server kept everything).
    if (window.id !== 0 && !window.serverPopulated) return
    const slotOffset = window.inventoryStart - bot.inventory.inventoryStart
    for (let i = window.inventoryStart; i < window.inventoryEnd; i++) {
      const item = window.slots[i]
      const slot = i - slotOffset
      if (item) {
        item.slot = slot
      }
      if (!Item.equal(bot.inventory.slots[slot], item, true)) bot.inventory.updateSlot(slot, item)
    }
  }

  function tradeMatch (limitItem, targetItem) {
    return (
      targetItem !== null &&
      limitItem !== null &&
      targetItem.type === limitItem.type &&
      targetItem.count >= limitItem.count
    )
  }

  function expectTradeUpdate (window) {
    const trade = window.selectedTrade
    const hasItem = !!window.slots[2]

    // The result slot is present iff every input is satisfied.
    const satisfied = tradeMatch(trade.inputItem1, window.slots[0]) &&
      (!trade.hasItem2 || tradeMatch(trade.inputItem2, window.slots[1]))
    return hasItem !== satisfied
  }

  async function waitForWindowUpdate (window, slot) {
    // The server recomputes the crafting result slot after any click in the
    // crafting area, including picking up the result (which consumes the
    // ingredients). Waiting for that resync on result clicks too keeps
    // follow-up clicks and close_window from racing ahead of the craft.
    if (window.type === 'minecraft:inventory') {
      if (slot >= 0 && slot <= 4) {
        await once(bot.inventory, 'updateSlot:0')
      }
    } else if (window.type === 'minecraft:crafting') {
      if (slot >= 0 && slot <= 9) {
        await once(bot.currentWindow, 'updateSlot:0')
      }
    } else if (window.type === 'minecraft:merchant') {
      const toUpdate = []
      if (slot <= 1 && !window.selectedTrade.tradeDisabled && expectTradeUpdate(window)) {
        toUpdate.push(once(bot.currentWindow, 'updateSlot:2'))
      }
      if (slot === 2) {
        for (const item of bot.currentWindow.containerItems()) {
          toUpdate.push(once(bot.currentWindow, `updateSlot:${item.slot}`))
        }
      }
      await Promise.all(toUpdate)

      if (slot === 2 && !window.selectedTrade.tradeDisabled && expectTradeUpdate(window)) {
        // After the trade goes through, if the inputs are still satisfied,
        // expect another update in slot 2
        await once(bot.currentWindow, 'updateSlot:2')
      }
    }
  }

  function confirmTransaction (windowId, actionId, accepted) {
    // drop the queue entries for all the clicks that the server did not send
    // transaction packets for.
    // Also reject transactions that aren't sent from mineflayer
    let click = windowClickQueue[0]
    if (click === undefined || !windowClickQueue.some(clicks => clicks.id === actionId)) {
      // mimic vanilla client and send a rejection for faulty transaction packets
      bot._client.write('transaction', {
        windowId,
        action: actionId,
        accepted: true
        // bot.emit(`confirmTransaction${click.id}`, false)
      })
      return
    }
    // shift it later if packets are sent out of order
    click = windowClickQueue.shift()

    assert.ok(click.id <= actionId)
    while (actionId > click.id) {
      onAccepted()
      click = windowClickQueue.shift()
    }
    assert.ok(click)

    if (accepted) {
      onAccepted()
    } else {
      onRejected()
    }
    updateHeldItem()

    function onAccepted () {
      const window = windowId === 0 ? bot.inventory : bot.currentWindow
      if (!window || window.id !== click.windowId) return
      window.acceptClick(click)
      bot.emit(`confirmTransaction${click.id}`, true)
    }

    function onRejected () {
      bot._client.write('transaction', {
        windowId: click.windowId,
        action: click.id,
        accepted: true
      })
      bot.emit(`confirmTransaction${click.id}`, false)
    }
  }

  function getChangedSlots (oldSlots, newSlots) {
    assert.equal(oldSlots.length, newSlots.length)

    const changedSlots = []

    for (let i = 0; i < newSlots.length; i++) {
      if (!Item.equal(oldSlots[i], newSlots[i])) {
        changedSlots.push(i)
      }
    }

    return changedSlots
  }

  // Bounded response wait after each 1.17+ click. Server semantics (wire-
  // proven on Paper 1.21.1): a click whose stateId matches and whose predicted
  // changedSlots agree is answered with SILENCE; any divergence is answered
  // with set_slot corrections / a full-state resync within a server tick.
  // The barrier: wait until the channel has been QUIET for CLICK_QUIET_MS
  // (ping-adjusted) — i.e. the response burst, if any, has ended and every
  // correction in it has been applied locally. Only then is the local
  // cursor/grid provably the server's, and the next click is built on truth
  // instead of racing it. Cursor and craft-grid state are mutated ONLY by our
  // own clicks server-side, so per-click quiet barriers keep those two — the
  // craft-critical state — in lockstep even while pickups churn the inventory
  // slots (those get corrected in-burst and re-read before use).
  // Tradeoff: a click costs ~quiet-gap ms (bounded by CLICK_SETTLE_CAP_MS);
  // that is the price of the acknowledgment 1.17+ removed, and roughly the
  // pacing a human-clicked vanilla client gives the server for free.
  function waitForClickSettle (window) {
    return new Promise(resolve => {
      const client = bot._client
      const ping = bot.player?.ping ?? 0
      const quietMs = Math.min(Math.max(CLICK_QUIET_MS, ping + CLICK_QUIET_MS), 300)
      let quietTimer = null
      let capTimer = null
      const cleanup = () => {
        clearTimeout(quietTimer)
        clearTimeout(capTimer)
        client.removeListener('set_slot', onTraffic)
        client.removeListener('window_items', onTraffic)
        bot.removeListener('windowClose', onClose)
      }
      const finish = () => { cleanup(); resolve() }
      const onTraffic = packet => {
        const wid = normWindowId(packet.windowId)
        if (wid !== window.id && wid !== 0 && wid !== -1 && wid !== -2) return
        clearTimeout(quietTimer)
        quietTimer = setTimeout(finish, quietMs)
      }
      const onClose = () => finish()
      client.on('set_slot', onTraffic)
      client.on('window_items', onTraffic)
      bot.on('windowClose', onClose)
      quietTimer = setTimeout(finish, quietMs)
      capTimer = setTimeout(finish, CLICK_SETTLE_CAP_MS)
    })
  }

  function clickItem (item) {
    // Container clicks in 26.4 encode an empty predicted stack as an absent HashedSlot.
    if (is264Release(bot.version) && !item) return null
    return Item.toNotch(item)
  }

  async function clickWindow (slot, mouseButton, mode, targetWindow = null) {
    // if you click on the quick bar and have dug recently,
    // wait a bit
    if (slot >= bot.QUICK_BAR_START && bot.lastDigTime != null) {
      let timeSinceLastDig
      while ((timeSinceLastDig = new Date() - bot.lastDigTime) < DIG_CLICK_TIMEOUT) {
        await sleep(DIG_CLICK_TIMEOUT - timeSinceLastDig)
      }
    }
    // Multi-click sequences (craft, transfer, putAway...) pass the window they
    // started on. If the server closed it mid-sequence, FAIL the click instead
    // of silently rerouting it to windowId 0 — rerouted container-numbered
    // clicks land on hotbar/armor slots (equip scramble) and strand the
    // sequence's cursor stack (wire-proven dead-window class).
    if (targetWindow && targetWindow.id !== bot.inventory.id &&
        (!bot.currentWindow || bot.currentWindow.id !== targetWindow.id ||
          (is264Release(bot.version) && bot.currentWindow !== targetWindow))) {
      throw new Error(`Window ${targetWindow.id} (${targetWindow.type}) closed during click sequence`)
    }
    const window = targetWindow || bot.currentWindow || bot.inventory

    assert.ok(mode >= 0 && mode <= 6)
    const actionId = createActionNumber()

    const click = {
      slot,
      mouseButton,
      mode,
      id: actionId,
      windowId: window.id,
      item: slot === -999 ? null : window.slots[slot]
    }

    let changedSlots
    if (bot.supportFeature('transactionPacketExists')) {
      windowClickQueue.push(click)
    } else {
      if (
      // this array indicates the clicks that return changedSlots
        [
          0,
          // 1,
          // 2,
          3,
          4
          // 5,
          // 6
        ].includes(click.mode)) {
        changedSlots = window.acceptClick(click)
      } else {
        // this is used as a fallback
        const oldSlots = JSON.parse(JSON.stringify(window.slots))

        window.acceptClick(click)

        changedSlots = getChangedSlots(oldSlots, window.slots)
      }

      changedSlots = changedSlots.map(slot => {
        return {
          location: slot,
          item: clickItem(window.slots[slot])
        }
      })
    }

    // WHEN ADDING SUPPORT FOR OTHER CLICKS, MAKE SURE TO CHANGE changedSlots TO SUPPORT THEM
    if (bot.supportFeature('stateIdUsed')) { // 1.17.1 +
      bot._client.write('window_click', {
        windowId: window.id,
        stateId: stateIdFor(window.id),
        slot,
        mouseButton,
        mode,
        changedSlots,
        cursorItem: clickItem(window.selectedItem)
      })
    } else if (bot.supportFeature('actionIdUsed')) { // <= 1.16.5
      bot._client.write('window_click', {
        windowId: window.id,
        slot,
        mouseButton,
        action: actionId,
        mode,
        // Must match what the server's own click handling returns.
        item: Item.toNotch((mode === 2 || mode === 4 || (mode === 1 && bot.supportFeature('quickMoveClickSendsEmptyItem'))) ? null : click.item)
      })
    } else { // 1.17
      bot._client.write('window_click', {
        windowId: window.id,
        slot,
        mouseButton,
        mode,
        changedSlots,
        cursorItem: Item.toNotch(window.selectedItem)
      })
    }

    if (bot.supportFeature('transactionPacketExists')) {
      const response = once(bot, `confirmTransaction${actionId}`)
      if (!window.transactionRequiresConfirmation(click)) {
        confirmTransaction(window.id, actionId, true)
      }
      const [success] = await withTimeout(response, WINDOW_TIMEOUT)
        .catch(() => {
          throw new Error(`Server didn't respond to transaction for clicking on slot ${slot} on window with id ${window?.id}.`)
        })
      if (!success) {
        throw new Error(`Server rejected transaction for clicking on slot ${slot}, on window with id ${window?.id}.`)
      }
    } else if (window.type === 'minecraft:merchant') {
      // trades need their slot-2 output semantics, not just packet pacing
      await waitForWindowUpdate(window, slot)
    } else {
      // 1.17+: bounded per-click settle. The old waitForWindowUpdate waited
      // for "any update of the result slot", which under concurrent traffic
      // is satisfied by HISTORIC updates — the whole click burst then runs
      // ahead of the server's queue and client/server apply the same clicks
      // to different window contents.
      await waitForClickSettle(window)
    }
  }

  async function putAway (slot, targetWindow = null) {
    const window = targetWindow || bot.currentWindow || bot.inventory
    const promisePutAway = once(window, `updateSlot:${slot}`)
    const start = window.inventoryStart
    const end = window.inventoryEnd
    const item = window.slots[slot]
    // A shift click on a result slot repeats the craft or trade while the
    // inputs cover it, and does nothing when the inventory has no room.
    const resultSlot = slot === window.craftingResultSlot || (window.type === 'minecraft:merchant' && slot === 2)
    const room = item && (window.findItemRange(start, end, item.type, item.metadata, true, item.nbt) || window.firstEmptySlotRange(start, end) !== null)
    if (room && !resultSlot) {
      await clickWindow(slot, 0, 1, window)
    } else {
      await clickWindow(slot, 0, 0, window)
      await putSelectedItemRange(start, end, window, null)
    }
    await promisePutAway
  }

  async function moveSlotItem (sourceSlot, destSlot) {
    const window = bot.currentWindow || bot.inventory
    await clickWindow(sourceSlot, 0, 0, window)
    await clickWindow(destSlot, 0, 0, window)
    // if we're holding an item, put it back where the source item was.
    // otherwise we're done.
    updateHeldItem()
    if (bot.inventory.selectedItem) {
      await clickWindow(sourceSlot, 0, 0, window)
    }
  }

  bot._client.on('transaction', (packet) => {
    // confirm transaction
    confirmTransaction(packet.windowId, packet.action, packet.accepted)
  })

  bot._client.on('held_item_slot', (packet) => {
    // held item change
    bot.setQuickBarSlot(packet.slot)
  })

  // At most one window is ever opening (bot.currentWindow is a single slot),
  // so at most one pending `setWindowItems:<id>` once-listener may exist. It
  // must be torn down when the window closes (or another opens) before the
  // items arrive — otherwise it lingers forever and, because window ids
  // recycle, can later fire windowOpen with a stale window object.
  let pendingWindowOpen = null // { event, handler }
  function clearPendingWindowOpen () {
    if (pendingWindowOpen) {
      bot.off(pendingWindowOpen.event, pendingWindowOpen.handler)
      pendingWindowOpen = null
    }
  }

  // (F45 inventory_self_model_desync) LIVE shared-segment mirror. While a
  // container is open the server syncs the player's main+hotbar through the
  // CONTAINER's window id, and local click predictions land on the container
  // window too — bot.inventory (the self-model every HUD prompt and craft
  // precondition reads) historically learned of the session's deltas only via
  // copyInventory at CLIENT-initiated close. A SERVER-initiated close
  // (stillValid fail: walked away, block broken — routine under pathfinding
  // load) dropped the whole session: withdrawn items / craft results became
  // invisible (rig C1: stone_pickaxe client 0 vs server 1, spruce_planks
  // client 0 vs server 3 — the owner-watched F45 shape), deposits resurrected
  // client-side (rig C2: cobblestone client 29 vs server 9). Mirroring every
  // shared-segment updateSlot into bot.inventory as it happens closes that
  // door and also makes mid-session HUD reads truthful (rig C5: pickups were
  // client-invisible until close). In-place count mutations that bypass
  // updateSlot (prismarine-windows drop-click decrements) are settled by the
  // guarded copyInventory that now runs on BOTH close paths.
  const cloneItem = (item) => (item ? Object.assign(Object.create(Object.getPrototypeOf(item)), item) : null)
  function mirrorSharedSegment (window) {
    if (!window || window.id === 0) return
    if (typeof window.inventoryStart !== 'number' || typeof window.inventoryEnd !== 'number') return
    window.on('updateSlot', (slot, oldItem, newItem) => {
      if (slot < window.inventoryStart || slot >= window.inventoryEnd) return
      const invSlot = slot - window.inventoryStart + 9
      if (invSlot < 9 || invSlot > 44) return
      if (Item.equal(bot.inventory.slots[invSlot], newItem, true)) return
      // clone: updateSlot stamps .slot onto the object it stores — the
      // container view and the inventory view must not share one mutable item
      bot._setSlot(invSlot, cloneItem(newItem), bot.inventory)
    })
  }

  function prepareWindow (window) {
    clearPendingWindowOpen()
    mirrorSharedSegment(window)
    // Don't emit windowOpen until we have the slot data. The server always
    // sends open_window before this menu's window_items (TCP-ordered), so
    // there is nothing to pre-apply here — the old "stashed window_items"
    // path only ever fired for a STALE stash left by a closed window whose
    // id got recycled, corrupting the fresh window.
    const event = `setWindowItems:${window.id}`
    const handler = () => {
      pendingWindowOpen = null
      extendWindow(window)
      bot.emit('windowOpen', window)
    }
    pendingWindowOpen = { event, handler }
    bot.once(event, handler)
  }

  bot._client.on('open_window', (packet) => {
    // open window
    lastClosedWindow = null
    bot.currentWindow = windows.createWindow(packet.windowId,
      packet.inventoryType, packet.windowTitle, packet.slotCount)
    prepareWindow(bot.currentWindow)
  })
  bot._client.on('open_horse_window', (packet) => {
    // open window
    bot.currentWindow = windows.createWindow(packet.windowId,
      'HorseWindow', 'Horse', packet.nbSlots)
    prepareWindow(bot.currentWindow)
  })
  bot._client.on('close_window', (packet) => {
    // server-initiated close (stillValid failure: walked away, block broken,
    // ...). In-flight click sequences on this window abort via the
    // targetWindow guard in clickWindow; grid/cursor contents come back on
    // the -2/-1 correction channels, which are honored above.
    clearPendingWindowOpen()
    const oldWindow = bot.currentWindow
    if (oldWindow && oldWindow.id !== 0) {
      // (F45 walkaway door) settle the session's shared segment into the
      // self-model exactly like a client-initiated close does. The live
      // mirror keeps them coherent event-by-event; this copy catches the
      // in-place count mutations that never emitted updateSlot. Guarded:
      // copyInventory refuses unpopulated (half-open) windows.
      copyInventory(oldWindow)
      stateIds.delete(oldWindow.id)
    }
    bot.currentWindow = null
    bot.emit('windowClose', oldWindow)
  })
  // Window ids restart with the player entity, so a later window can reuse
  // the closed one's id and its early sync must not be taken for a trailing one.
  bot._client.on('respawn', () => { lastClosedWindow = null })
  bot._client.on('login', () => {
    lastClosedWindow = null
    // close window when switch subserver
    clearPendingWindowOpen()
    stateIds.clear()
    const oldWindow = bot.currentWindow
    if (!oldWindow) return
    bot.currentWindow = null
    bot.emit('windowClose', oldWindow)
  })
  bot._setSlot = (slotId, newItem, window = bot.inventory) => {
    // set slot
    const oldItem = window.slots[slotId]
    window.updateSlot(slotId, newItem)
    updateHeldItem()
    bot.emit(`setSlot:${window.id}`, oldItem, newItem)
  }
  // vanilla Inventory indexing (set_slot windowId -2): 0-8 hotbar,
  // 9-35 main, 36-39 armor (boots->helmet), 40 offhand -> window-0 slots
  function directInvSlotToWindow0 (slot) {
    if (slot >= 0 && slot <= 8) return 36 + slot // hotbar
    if (slot >= 9 && slot <= 35) return slot // main inventory
    if (slot >= 36 && slot <= 39) return 44 - slot // 36 boots->8 ... 39 helmet->5
    if (slot === 40) return 45 // offhand
    return null
  }
  // Per-slot degrade-gracefully guard (capability-fruit F1): a stack whose
  // network payload prismarine-item cannot convert must never abort the rest
  // of a window_items/set_slot sync. It degrades to an id+count item with
  // components flagged unknown instead of throwing out of the handler (which
  // would leave every later slot of the sync dark). Slots the protocol layer
  // already salvaged as prefix stubs arrive pre-flagged via
  // componentsTruncated and keep that flag on the resulting Item.
  let slotDegradeCount = 0
  function safeFromNotch (networkItem) {
    try {
      const item = Item.fromNotch(networkItem)
      if (item && networkItem?.componentsTruncated) item.componentsUnknown = true
      return item
    } catch (err) {
      let stub = null
      try {
        // retry with the component/nbt payload stripped — keeps id+count
        // visible (works on both the components era and the nbt era)
        stub = Item.fromNotch({
          ...networkItem,
          components: [],
          removeComponents: [],
          addedComponentCount: 0,
          removedComponentCount: 0,
          nbtData: undefined
        })
        if (stub) stub.componentsUnknown = true
      } catch { stub = null }
      if (++slotDegradeCount === 1 || slotDegradeCount % 100 === 0) {
        console.warn(`[inventory] slot payload degraded to ${stub ? 'id+count' : 'empty'} (${slotDegradeCount} so far): ${err.message}`)
      }
      return stub
    }
  }
  bot._client.on('set_slot', (packet) => {
    const wid = normWindowId(packet.windowId)
    const newItem = safeFromNotch(packet.item)
    if (wid === -1) {
      // cursor correction for the active menu. Dropping it leaves the local
      // cursor on a diverged timeline for the rest of the session (this is
      // the channel that decides "vanish" vs "phantom persists").
      const active = bot.currentWindow || bot.inventory
      active.selectedItem = newItem
      updateHeldItem()
      return
    }
    if (wid === -2) {
      // direct player-inventory write (the server returns crafting-grid /
      // cursor contents through this channel after a container closes)
      const invSlot = directInvSlotToWindow0(packet.slot)
      if (invSlot === null) return
      bot._setSlot(invSlot, newItem, bot.inventory)
      // the open container's shared segment views the same backing inventory
      const cur = bot.currentWindow
      if (cur && invSlot >= 9 && invSlot <= 44) {
        cur.updateSlot(cur.inventoryStart + (invSlot - 9), newItem ? safeFromNotch(packet.item) : null)
      }
      return
    }
    const window = wid === 0 ? bot.inventory : bot.currentWindow
    if (!window || window.id !== wid) {
      // Trailing sync for a window we already closed client-side. Slots in
      // its player-inventory region still describe bot.inventory — apply
      // them or the model keeps items the server has since moved.
      if (lastClosedWindow && wid === lastClosedWindow.id &&
        packet.slot >= lastClosedWindow.inventoryStart && packet.slot < lastClosedWindow.inventoryEnd) {
        const invSlot = packet.slot - (lastClosedWindow.inventoryStart - bot.inventory.inventoryStart)
        bot._setSlot(invSlot, newItem)
      }
      return
    }
    bot._setSlot(packet.slot, newItem, window)
    if (wid === 0) {
      // (F45 C5 class) a direct w=0 write landing mid-container-session must
      // also reach the open window's shared segment — otherwise the close-time
      // copyInventory stomps it with the stale container view. Mirror image of
      // the -2 branch above; the live mirror's Item.equal guard makes the
      // reflected write idempotent.
      const cur = bot.currentWindow
      if (cur && packet.slot >= 9 && packet.slot <= 44 &&
          typeof cur.inventoryStart === 'number') {
        cur.updateSlot(cur.inventoryStart + (packet.slot - 9), cloneItem(newItem))
      }
    }
  })
  // set_player_inventory uses vanilla Inventory indices (0-8 hotbar, 9-35 main,
  // 36-39 armor from feet to head, 40 offhand), not window 0 slot numbers
  // (36-44 hotbar, 9-35 main, 5-8 armor from head to feet, 45 offhand)
  function playerInventorySlotToWindow (slotId) {
    if (slotId <= 8) return slotId + 36 // hotbar
    if (slotId >= 36 && slotId <= 39) return 44 - slotId // armor
    if (slotId === 40) return 45 // offhand
    return slotId // main inventory
  }
  // 1.21.9+ uses set_player_inventory for server-initiated inventory changes
  // (e.g. console /give) instead of set_slot
  bot._client.on('set_player_inventory', (packet) => {
    const newItem = safeFromNotch(packet.contents) // F1 per-slot degrade guard, same as set_slot
    bot._setSlot(playerInventorySlotToWindow(packet.slotId), newItem)
  })
  bot.inventory.on('updateSlot', (index) => {
    if (index === bot.quickBarSlot + bot.inventory.hotbarStart) {
      bot.emit('heldItemChanged', bot.heldItem)
    }
  })
  bot._client.on('window_items', (packet) => {
    const wid = normWindowId(packet.windowId)
    const window = wid === 0 ? bot.inventory : bot.currentWindow
    if (!window || window.id !== wid) {
      // Full state for a window we no longer (or don't yet) have. Window ids
      // recycle, so NEVER stash this against the id for later application —
      // a stale stash applied to a future window corrupts it wholesale.
      // Instead heal the one segment that is unambiguous across every
      // standard container: the shared player inventory (last 36 slots =
      // main 27 + hotbar 9).
      const items = packet.items ?? []
      if (wid > 0 && items.length >= 36) {
        const base = items.length - 36
        for (let i = 0; i < 36; ++i) {
          bot.inventory.updateSlot(9 + i, safeFromNotch(items[base + i]))
        }
        updateHeldItem()
      }
      return
    }

    // set window items
    for (let i = 0; i < packet.items.length; ++i) {
      const item = safeFromNotch(packet.items[i])
      window.updateSlot(i, item)
    }
    // (F45) full state received — this window is now a legal copyInventory
    // source (see the halfopen-wipe guard there).
    window.serverPopulated = true
    // 1.17.1+ full resyncs carry the server's cursor stack — honor it, the
    // cursor has no other unsolicited correction path
    if (packet.carriedItem !== undefined) {
      window.selectedItem = safeFromNotch(packet.carriedItem)
    }
    updateHeldItem()
    bot.emit(`setWindowItems:${window.id}`)
  })

  // 1.17.1+ servers only answer a click when their record of the client is
  // stale, so a click they ignored is never reported. A no-op click carrying
  // an impossible stateId always gets the full window state back.
  async function syncWindow (window) {
    if (!bot.supportFeature('stateIdUsed')) return
    const synced = once(bot, `setWindowItems:${window.id}`)
    bot._client.write('window_click', {
      windowId: window.id,
      stateId: -1,
      slot: -999,
      mouseButton: 2, // end of a drag that never started
      mode: 5,
      changedSlots: [],
      cursorItem: clickItem(window.selectedItem)
    })
    await synced
  }
  bot._syncWindow = syncWindow

  /**
   * Convert a vector direction to minecraft packet number direction
   * @param {Vec3} v
   * @returns {number}
   */
  function vectorToDirection (v) {
    if (v.y < 0) {
      return 0
    } else if (v.y > 0) {
      return 1
    } else if (v.z < 0) {
      return 2
    } else if (v.z > 0) {
      return 3
    } else if (v.x < 0) {
      return 4
    } else if (v.x > 0) {
      return 5
    }
    assert.ok(false, `invalid direction vector ${v}`)
  }

  bot.activateBlock = activateBlock
  bot.activateEntity = activateEntity
  bot.activateEntityAt = activateEntityAt
  bot.consume = consume
  bot.activateItem = activateItem
  bot.deactivateItem = deactivateItem

  // not really in the public API
  bot.clickWindow = clickWindow
  bot.putSelectedItemRange = putSelectedItemRange
  bot.putAway = putAway
  bot.closeWindow = closeWindow
  bot.reconcileCraftingGrid = reconcileCraftingGrid
  bot.transfer = transfer
  bot.openBlock = openBlock
  bot.openEntity = openEntity
  bot.moveSlotItem = moveSlotItem
  bot.updateHeldItem = updateHeldItem
}
