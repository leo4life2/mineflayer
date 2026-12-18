const assert = require('assert')
const { is264Release } = require('../version')
const { once, onceWithCleanup, createTask } = require('../promise_utils')

module.exports = inject

// ms to wait for the crafting window to open / for the server to populate the
// result slot with the REAL craft result. Bounded so a server-side dead window
// (table broken / walked away mid-craft) errors instead of hanging bot.craft.
const CRAFT_WINDOW_TIMEOUT = 5000
const CRAFT_RESULT_TIMEOUT = 5000

function inject (bot) {
  const Item = require('prismarine-item')(bot.registry)
  const Recipe = require('prismarine-recipe')(bot.registry).Recipe
  let windowCraftingTable
  // (F21 craft_result_desync) the craft batch currently driving clicks; a
  // caller that abandons the await (abort preemption) MUST NOT leave the click
  // chain running — bot.cancelCraft() flags the session and the chain halts at
  // the next click boundary instead of interleaving with the preempting
  // command's clicks over the shared cursor (run-11 line 316-317 trigger).
  let activeCraftSession = null

  let craftLife
  if (is264Release(bot.version)) {
    const leaveWorld = () => {
      cancelCraft()
      craftLife?.abort(new Error('craft cancelled — left the world'))
      craftLife = undefined
      windowCraftingTable = undefined
    }
    for (const event of ['death', 'respawn', 'end']) bot.on(event, leaveWorld)
  }

  function closeCraftingWindow () {
    if (!windowCraftingTable) return
    // Only close a window that is still actually open: writing close_window
    // for a server-side dead id and copying its (stale) shared segment back
    // into the inventory would overwrite server corrections.
    if (bot.currentWindow && bot.currentWindow.id === windowCraftingTable.id &&
        (!is264Release(bot.version) || bot.currentWindow === windowCraftingTable)) {
      bot.closeWindow(windowCraftingTable)
    }
    windowCraftingTable = undefined
  }

  async function craft (recipe, count, craftingTable) {
    assert.ok(recipe)
    count = parseInt(count ?? 1, 10)
    if (recipe.requiresTable && !craftingTable) {
      throw new Error('Recipe requires craftingTable, but one was not supplied: ' + JSON.stringify(recipe))
    }
    const session = { cancelled: false }
    // Window-open replies have no request id. On 26.4 a replacement must wait
    // for the previous batch to finish its exact-window cleanup before starting.
    const previous = activeCraftSession
    let life
    if (is264Release(bot.version)) {
      craftLife ??= new AbortController()
      life = craftLife.signal
      session.finished = createTask()
      if (previous) previous.cancelled = true
    }
    activeCraftSession = session
    const checkCancelled = () => {
      if (life?.aborted) throw life.reason
      if (session.cancelled) throw new Error('craft cancelled — click chain halted before the next click')
    }

    let started = false
    try {
      if (previous?.finished) {
        await previous.finished.promise
        checkCancelled()
      }
      started = true
      if (!craftingTable) {
        // (F21) Personal-grid craft: never ASSUME the grid is empty.
        // 1) A vanilla player cannot craft in the 2x2 with a container open —
        //    close it properly first (clicking window 0 under an open
        //    container is silently dropped by the server: guaranteed timeout).
        // 2) Reconcile the server-side grid (close_window(0)): debris parked
        //    by any earlier abandoned/corrupted sequence is returned to the
        //    inventory before we place ingredients, so shapeless crafts can
        //    never mismatch against invisible leftovers (run-11's 42
        //    consecutive plank failures) and occupied-slot clicks can never
        //    swallow the cursor stack.
        if (bot.currentWindow) bot.closeWindow(bot.currentWindow)
        await bot.reconcileCraftingGrid()
      }
      for (let i = 0; i < count; i++) {
        checkCancelled()
        await craftOnce(recipe, craftingTable, checkCancelled, life)
      }

      closeCraftingWindow()
    } catch (err) {
      if (!started || life?.aborted) throw err
      closeCraftingWindow()
      // (F21) error/cancel path: a half-placed grid or a stranded cursor
      // stack would otherwise stay parked server-side and poison every later
      // shapeless craft. Return it to the inventory the way a vanilla client
      // does (close_window(0)); table windows are already handled by
      // closeCraftingWindow above.
      if (!craftingTable) {
        try { await bot.reconcileCraftingGrid() } catch { /* reconcile is best-effort on the error path */ }
      }
      throw new Error(err)
    } finally {
      if (activeCraftSession === session) activeCraftSession = null
      session.finished?.finish()
    }
  }

  // (F21) halt the in-flight craft click chain at its next click boundary.
  // For callers whose await was abandoned (withAbort preemption): call this at
  // abort time so the background chain stops mutating the shared cursor/grid;
  // the chain's own error path then reconciles the grid. Restorative phases
  // (returning the cursor stack, grabbing an already-produced result) are NOT
  // interrupted — only new ingredient placements are.
  function cancelCraft () {
    if (activeCraftSession) activeCraftSession.cancelled = true
  }

  // Wait for the server's REAL result-slot content (identity-checked) —
  // the client must never invent the outcome of a craft. Historic resync
  // noise cannot satisfy this wait: only the expected result item does.
  function waitForCraftResult (window, recipe) {
    const matches = item => item != null && item.type === recipe.result.id &&
      (recipe.result.metadata == null || item.metadata === recipe.result.metadata)
    if (matches(window.slots[0])) return Promise.resolve()
    return new Promise((resolve, reject) => {
      let timer = null
      const cleanup = () => {
        clearTimeout(timer)
        window.removeListener('updateSlot:0', onUpdate)
        bot.removeListener('windowClose', onClose)
      }
      const onUpdate = (oldItem, newItem) => {
        if (matches(newItem)) { cleanup(); resolve() }
      }
      const onClose = () => {
        cleanup()
        reject(new Error('crafting window closed by the server before the craft result appeared'))
      }
      window.on('updateSlot:0', onUpdate)
      bot.on('windowClose', onClose)
      timer = setTimeout(() => {
        cleanup()
        reject(new Error(`server never produced the expected craft result (item id ${recipe.result.id}) — craft rejected or window desynced`))
      }, CRAFT_RESULT_TIMEOUT)
    })
  }

  async function craftOnce (recipe, craftingTable, checkCancelled, life) {
    if (craftingTable) {
      if (!windowCraftingTable) {
        bot.activateBlock(craftingTable)
        const [window] = is264Release(bot.version)
          ? await onceWithCleanup(bot, 'windowOpen', {
            timeout: CRAFT_WINDOW_TIMEOUT,
            signal: life,
            checkCondition: window => window.type.startsWith('minecraft:crafting')
          })
          : await once(bot, 'windowOpen', CRAFT_WINDOW_TIMEOUT)
        if (life?.aborted) throw life.reason
        windowCraftingTable = window
        if (is264Release(bot.version)) checkCancelled()
      }
      if (!windowCraftingTable.type.startsWith('minecraft:crafting')) {
        throw new Error('crafting: non craftingTable used as craftingTable: ' + windowCraftingTable.type)
      }
      await startClicking(windowCraftingTable, 3, 3)
    } else {
      await startClicking(bot.inventory, 2, 2)
    }

    async function startClicking (window, w, h) {
      const extraSlots = unusedRecipeSlots()
      // (F21) grid slots THIS chain places ingredients into — the end-of-craft
      // consumption model (updateOutShape) is scoped to exactly these, so it
      // can never stomp a server correction for a slot the chain never touched.
      const usedGridSlots = new Set()
      let ingredientIndex = 0
      let originalSourceSlot = null
      let it
      if (recipe.inShape) {
        it = {
          x: 0,
          y: 0,
          row: recipe.inShape[0]
        }
        await clickShape()
      } else {
        await nextIngredientsClick()
      }

      function incrementShapeIterator () {
        it.x += 1
        if (it.x >= it.row.length) {
          it.y += 1
          if (it.y >= recipe.inShape.length) return null
          it.x = 0
          it.row = recipe.inShape[it.y]
        }
        return it
      }

      async function nextShapeClick () {
        if (incrementShapeIterator()) {
          await clickShape()
        } else if (!recipe.ingredients) {
          await putMaterialsAway()
        } else {
          await nextIngredientsClick()
        }
      }

      async function clickShape () {
        // (F21) cancellation boundary: halt BEFORE the next destructive
        // placement click; restorative phases below are never interrupted.
        checkCancelled()
        const destSlot = slot(it.x, it.y)
        const ingredient = it.row[it.x]
        if (ingredient.id === -1) return nextShapeClick()
        if (!window.selectedItem || window.selectedItem.type !== ingredient.id ||
          (ingredient.metadata != null &&
            window.selectedItem.metadata !== ingredient.metadata)) {
          // we are not holding the item we need. click it.
          const sourceItem = window.findInventoryItem(ingredient.id, ingredient.metadata)
          if (!sourceItem) throw new Error('missing ingredient')
          if (originalSourceSlot == null) originalSourceSlot = sourceItem.slot
          await bot.clickWindow(sourceItem.slot, 0, 0, window)
        }
        usedGridSlots.add(destSlot)
        await bot.clickWindow(destSlot, 1, 0, window)
        await nextShapeClick()
      }

      async function nextIngredientsClick () {
        // (F21) cancellation boundary — see clickShape.
        checkCancelled()
        const ingredient = recipe.ingredients[ingredientIndex]
        const destSlot = extraSlots.pop()
        if (!window.selectedItem || window.selectedItem.type !== ingredient.id ||
          (ingredient.metadata != null &&
            window.selectedItem.metadata !== ingredient.metadata)) {
          // we are not holding the item we need. click it.
          const sourceItem = window.findInventoryItem(ingredient.id, ingredient.metadata)
          if (!sourceItem) throw new Error('missing ingredient')
          if (originalSourceSlot == null) originalSourceSlot = sourceItem.slot
          await bot.clickWindow(sourceItem.slot, 0, 0, window)
        }
        usedGridSlots.add(destSlot)
        await bot.clickWindow(destSlot, 1, 0, window)
        if (++ingredientIndex < recipe.ingredients.length) {
          await nextIngredientsClick()
        } else {
          await putMaterialsAway()
        }
      }

      async function putMaterialsAway () {
        const start = window.inventoryStart
        const end = window.inventoryEnd
        await bot.putSelectedItemRange(start, end, window, originalSourceSlot)
        await grabResult()
      }

      async function grabResult () {
        assert.strictEqual(window.selectedItem, null)
        // The old code INVENTED the result here (window.updateSlot(0, new
        // Item(...))) and picked the fabrication up — if the server had
        // no-oped the sequence (stale stateId, diverged cursor, dead window)
        // the client walked away holding a phantom item while the server
        // kept the materials. Wait for the server's real result instead.
        await waitForCraftResult(window, recipe)
        await bot.putAway(0, window)
        await updateOutShape()
      }

      async function updateOutShape () {
        // (F21) client-side consumption model, SCOPED. Taking the verified
        // result consumed one ingredient from each slot this chain placed
        // into — model exactly that. The old blanket null over every grid
        // slot stomped fresher server corrections for slots the chain never
        // touched (wire-caught: true grid-content corrections overwritten
        // ~120ms later), which made real grid desyncs invisible to the
        // client forever. Slots we DID use can still race a correction, but
        // any craft that ends in rejection/timeout now flows into the error
        // path's grid reconcile, which restores server truth wholesale.
        if (!recipe.outShape) {
          for (const _slot of usedGridSlots) {
            window.updateSlot(_slot, null)
          }
          return
        }
        const slotsToClick = []
        for (let y = 0; y < recipe.outShape.length; ++y) {
          const row = recipe.outShape[y]
          for (let x = 0; x < row.length; ++x) {
            const _slot = slot(x, y)
            let item = null
            if (row[x].id !== -1) {
              item = new Item(row[x].id, row[x].count, row[x].metadata || null)
              slotsToClick.push(_slot)
            }
            if (item !== null || usedGridSlots.has(_slot)) window.updateSlot(_slot, item)
          }
        }
        for (const _slot of slotsToClick) {
          await bot.putAway(_slot, window)
        }
      }

      function slot (x, y) {
        return 1 + x + w * y
      }

      function unusedRecipeSlots () {
        const result = []
        let x
        let y
        let row
        if (recipe.inShape) {
          for (y = 0; y < recipe.inShape.length; ++y) {
            row = recipe.inShape[y]
            for (x = 0; x < row.length; ++x) {
              if (row[x].id === -1) result.push(slot(x, y))
            }
            for (; x < w; ++x) {
              result.push(slot(x, y))
            }
          }
          for (; y < h; ++y) {
            for (x = 0; x < w; ++x) {
              result.push(slot(x, y))
            }
          }
        } else {
          for (y = 0; y < h; ++y) {
            for (x = 0; x < w; ++x) {
              result.push(slot(x, y))
            }
          }
        }
        return result
      }
    }
  }

  function recipesFor (itemType, metadata, minResultCount, craftingTable) {
    minResultCount = minResultCount ?? 1
    const results = []
    Recipe.find(itemType, metadata).forEach((recipe) => {
      if (requirementsMetForRecipe(recipe, minResultCount, craftingTable)) {
        results.push(recipe)
      }
    })
    return results
  }

  function recipesAll (itemType, metadata, craftingTable) {
    const results = []
    Recipe.find(itemType, metadata).forEach((recipe) => {
      if (!recipe.requiresTable || craftingTable) {
        results.push(recipe)
      }
    })
    return results
  }

  function requirementsMetForRecipe (recipe, minResultCount, craftingTable) {
    if (recipe.requiresTable && !craftingTable) return false

    // how many times we have to perform the craft to achieve minResultCount
    const craftCount = Math.ceil(minResultCount / recipe.result.count)

    // false if not enough inventory to make all the ones that we want
    for (let i = 0; i < recipe.delta.length; ++i) {
      const d = recipe.delta[i]
      if (bot.inventory.count(d.id, d.metadata) + d.count * craftCount < 0) return false
    }

    // otherwise true
    return true
  }

  bot.craft = craft
  bot.cancelCraft = cancelCraft
  bot.recipesFor = recipesFor
  bot.recipesAll = recipesAll
}
