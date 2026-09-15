const { performance } = require('perf_hooks')
const { createDoneTask, createTask } = require('../promise_utils')
const BlockFaces = require('prismarine-world').iterators.BlockFace
const { Vec3 } = require('vec3')
const repairToolMaterials = require('../materials_repair')
const playerAction = require('../player_action')

// Enable verbose digging logs while iterating on behavior
const DEBUG_DIGGING = false
// Maximum number of automatic restarts when dig becomes impossible
const MAX_DIG_RESTARTS = 3

module.exports = inject

function inject (bot) {
  const ACTION = playerAction(bot.registry)
  // 1.20.5+ minecraft-data ships tier-gated blocks ('incorrect_for_*_tool')
  // with no correct-tool speed multipliers — every dig on them would run at
  // multiplier 1 (stone pick on iron_ore: 4.5 s instead of vanilla 1.15 s).
  // Repair the registry's materials table once, data-driven; block.digTime
  // reads registry.materials at call time, so this covers bot.dig and every
  // other digTime consumer (e.g. pathfinder dig costs) uniformly.
  repairToolMaterials(bot.registry)

  let swingInterval = null
  let waitTimeout = null
  let lookMaintainInterval = null
  let physicsTickListener = null

  let diggingTask = createDoneTask()

  bot.targetDigBlock = null
  bot.targetDigFace = null
  bot.lastDigTime = null

  // Direct debug logging

  async function dig (block, forceLook, digFace) {
    if (DEBUG_DIGGING) console.log('[mineflayer.dig] called', { block: block ? { x: block.position.x, y: block.position.y, z: block.position.z, name: block.name } : null, forceLook, digFace })
    if (block === null || block === undefined) {
      throw new Error('dig was called with an undefined or null block')
    }

    const distance = block.position.distanceTo(bot.entity.position.offset(0, bot.entity.eyeHeight, 0))
    if (DEBUG_DIGGING) console.log('[mineflayer.dig] distance', distance)
    if (distance > 4.5) {
      // TRUTH GATE (F24 false_break_claim_submerged_dig): this used to
      // `return false` — a NON-throwing, ZERO-packet resolution that callers
      // read as a completed dig ("successfully broke" with the server block
      // intact, 8x in mission run 13). A dig that never consulted the server
      // must be distinguishable from a server-confirmed break: refusing to
      // start is an ERROR, not a resolution.
      const err = new Error(
        `dig target out of reach: eye to block corner ${distance.toFixed(2)} > 4.5 at ` +
        `(${block.position.x}, ${block.position.y}, ${block.position.z})`
      )
      err.code = 'DIG_TARGET_OUT_OF_REACH'
      err.eyeDistance = distance
      throw err
    }

    const worldBlock = bot.world?.getBlock(block.position)
    if (worldBlock) {
      if (worldBlock.type === 0) {
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] skipping dig; target already air', {
          position: { x: block.position.x, y: block.position.y, z: block.position.z }
        })
        bot.lastDigTime = performance.now()
        bot.emit('diggingCompleted', worldBlock)
        // Packet-less resolution (same truth class as the old out-of-reach
        // return): no dig ever reached the wire. The replicated client world
        // already shows air — report that class honestly instead of
        // masquerading as a fresh, server-confirmed break.
        return { serverConfirmed: false, reason: 'client_air_skip', position: block.position }
      }
      if (worldBlock.type === block.type) {
        block = worldBlock
      }
    }

    if (!digFace || typeof digFace === 'function') {
      digFace = 'auto'
    }

    bot.targetDigFace = 1 // Default (top)

    if (forceLook !== 'ignore') {
      if (digFace?.x || digFace?.y || digFace?.z) {
        // Determine the block face the bot should mine
        if (digFace.x) {
          bot.targetDigFace = digFace.x > 0 ? BlockFaces.EAST : BlockFaces.WEST
        } else if (digFace.y) {
          bot.targetDigFace = digFace.y > 0 ? BlockFaces.TOP : BlockFaces.BOTTOM
        } else if (digFace.z) {
          bot.targetDigFace = digFace.z > 0 ? BlockFaces.SOUTH : BlockFaces.NORTH
        }
        await bot.lookAt(
          block.position.offset(0.5, 0.5, 0.5).offset(digFace.x * 0.5, digFace.y * 0.5, digFace.z * 0.5),
          forceLook
        )
      } else if (digFace === 'raycast') {
        // Check faces that could be seen from the current position. If the delta is smaller then 0.5 that means the
        // bot can most likely not see the face as the block is 1 block thick
        // this could be false for blocks that have a smaller bounding box than 1x1x1
        const dx = bot.entity.position.x - (block.position.x + 0.5)
        const dy = bot.entity.position.y + bot.entity.eyeHeight - (block.position.y + 0.5)
        const dz = bot.entity.position.z - (block.position.z + 0.5)
        // Check y first then x and z
        const visibleFaces = {
          y: Math.sign(Math.abs(dy) > 0.5 ? dy : 0),
          x: Math.sign(Math.abs(dx) > 0.5 ? dx : 0),
          z: Math.sign(Math.abs(dz) > 0.5 ? dz : 0)
        }
        const validFaces = []
        const closerBlocks = []
        for (const i in visibleFaces) {
          if (!visibleFaces[i]) continue // skip as this face is not visible
          // target position on the target block face. -> 0.5 + (current face) * 0.5
          const targetPos = block.position.offset(
            0.5 + (i === 'x' ? visibleFaces[i] * 0.5 : 0),
            0.5 + (i === 'y' ? visibleFaces[i] * 0.5 : 0),
            0.5 + (i === 'z' ? visibleFaces[i] * 0.5 : 0)
          )
          const startPos = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
          const rayBlock = bot.world.raycast(startPos, targetPos.clone().subtract(startPos).normalize(), 5)
          if (rayBlock) {
            if (startPos.distanceTo(rayBlock.intersect) < startPos.distanceTo(targetPos)) {
              // Block is closer then the raycasted block
              closerBlocks.push(rayBlock)
              // continue since if distance is ever less, then we did not intersect the block we wanted,
              // meaning that the position of the intersected block is not what we want.
              continue
            }
            const rayPos = rayBlock.position
            if (
              rayPos.x === block.position.x &&
              rayPos.y === block.position.y &&
              rayPos.z === block.position.z
            ) {
              validFaces.push({
                face: rayBlock.face,
                targetPos: rayBlock.intersect
              })
            }
          }
        }

        if (validFaces.length > 0) {
          // Chose closest valid face
          let closest
          let distSqrt = 999
          for (const i in validFaces) {
            const tPos = validFaces[i].targetPos
            const cDist = new Vec3(tPos.x, tPos.y, tPos.z).distanceSquared(
              bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
            )
            if (distSqrt > cDist) {
              closest = validFaces[i]
              distSqrt = cDist
            }
          }
          await bot.lookAt(closest.targetPos, forceLook)
          bot.targetDigFace = closest.face
        } else if (closerBlocks.length === 0 && block.shapes.length === 0) {
          // no other blocks were detected and the block has no shapes.
          // The block in question is replaceable (like tall grass) so we can just dig it
          // TODO: do AABB + ray intercept check to this position for digFace.
          await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), forceLook)
        } else {
          // Block is obstructed return error?
          throw new Error('Block not in view')
        }
      } else {
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), forceLook)
      }
    }

    // In vanilla the client will cancel digging the current block once the other block is at the crosshair.
    // Todo: don't wait until lookAt is at middle of the block, but at the edge of it.
    if (bot.targetDigBlock) bot.stopDigging()

    diggingTask = createTask()
    const digStartedAt = performance.now()
    if (DEBUG_DIGGING) console.log('[mineflayer.dig] send START', { pos: block.position, face: bot.targetDigFace })
    // Begin digging: send START and setup tick-based progress
    bot._client.write('block_dig', {
      status: ACTION.START_DESTROY_BLOCK,
      location: block.position,
      face: bot.targetDigFace // default face is 1 (top)
    })
    bot.targetDigBlock = block
    bot.swingArm()

    if (DEBUG_DIGGING) console.log('[mineflayer.dig] swing init')
    swingInterval = setInterval(() => {
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] swing tick')
      bot.swingArm()
    }, 350)

    // Progressive dig integration @ 20Hz
    const TICK_MS = 50
    let progress = 0
    let startedAt = performance.now()
    let finishing = false
    let restarts = 0
    const digTimeState = {
      current: null,
      candidate: null,
      candidateTicks: 0
    }

    function abortAndRestart () {
      // Cancel current
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] abortAndRestart', {
        restarts,
        elapsed: performance.now() - startedAt,
        progress,
        target: bot.targetDigBlock ? { x: bot.targetDigBlock.position.x, y: bot.targetDigBlock.position.y, z: bot.targetDigBlock.position.z, name: bot.targetDigBlock.name } : null
      })
      bot._client.write('block_dig', {
        status: ACTION.ABORT_DESTROY_BLOCK,
        location: block.position,
        face: 0
      })
      // Restart
      bot._client.write('block_dig', {
        status: ACTION.START_DESTROY_BLOCK,
        location: block.position,
        face: bot.targetDigFace
      })
      startedAt = performance.now()
      progress = 0
      finishing = false
      restarts++
    }

    physicsTickListener = () => {
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] physics tick', { target: bot.targetDigBlock ? { x: bot.targetDigBlock.position.x, y: bot.targetDigBlock.position.y, z: bot.targetDigBlock.position.z } : null })
      if (!bot.targetDigBlock) return
      // Abort if target block conditions are no longer valid mid-dig
      const eyePos = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
      const targetCenter = block.position.offset(0.5, 0.5, 0.5)
      const reachDistance = targetCenter.distanceTo(eyePos)
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] reachDistance', reachDistance)

      // If the block is suddenly out of reach, terminate digging
      if (reachDistance > 5.1) {
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] stopDigging because reachDistance > 5.1', {
          reachDistance,
          target: { x: block.position.x, y: block.position.y, z: block.position.z, water: bot.entity.isInWater }
        })
        bot.stopDigging()
        return
      }

      // If the chunk unloaded or block reference disappeared, terminate digging
      const worldBlock = bot.world?.getBlock(block.position)
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] worldBlock check', { worldBlock: worldBlock ? { type: worldBlock.type, name: worldBlock.name } : null })
      if (!worldBlock) {
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] stopDigging because worldBlock missing', {
          position: { x: block.position.x, y: block.position.y, z: block.position.z }
        })
        bot.stopDigging()
        return
      }

      // If the block changed to a different type (and not air event yet), terminate digging
      if (worldBlock.type !== block.type && worldBlock.type !== 0) {
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] stopDigging because block changed type', {
          expected: { type: block.type, name: block.name },
          world: { type: worldBlock.type, name: worldBlock.name }
        })
        bot.stopDigging()
        return
      }

      // Re-evaluate current dig time with dynamic conditions
      const rawDigMs = bot.digTime(block)
      if (digTimeState.current === null) {
        digTimeState.current = rawDigMs
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] digMs initialise', { digMs: rawDigMs })
      } else if (rawDigMs !== digTimeState.current) {
        if (digTimeState.candidate !== null && rawDigMs === digTimeState.candidate) {
          digTimeState.candidateTicks++
          if (digTimeState.candidateTicks >= 2) {
            const previous = digTimeState.current
            digTimeState.current = rawDigMs
            digTimeState.candidate = null
            digTimeState.candidateTicks = 0
            startedAt = performance.now()
            if (DEBUG_DIGGING) console.log('[mineflayer.dig] digMs committed after debounce', { previous, digMs: rawDigMs, progress })
          }
        } else {
          digTimeState.candidate = rawDigMs
          digTimeState.candidateTicks = 1
          if (DEBUG_DIGGING) console.log('[mineflayer.dig] digMs candidate detected', { candidate: rawDigMs, current: digTimeState.current })
        }
      } else if (digTimeState.candidate !== null) {
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] digMs candidate reset', { candidate: digTimeState.candidate, current: digTimeState.current })
        digTimeState.candidate = null
        digTimeState.candidateTicks = 0
      }

      const digMs = digTimeState.current ?? rawDigMs
      if (!Number.isFinite(digMs) || digMs <= 0) {
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] abort because invalid digMs', {
          digMs,
          rawDigMs,
          state: digTimeState
        })
        bot.stopDigging()
        return
      }
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] digMs update', {
        digMs,
        underwater: bot.entity.isInWater,
        onGround: bot.entity.onGround,
        progress,
        elapsed: performance.now() - startedAt
      })
      progress += TICK_MS / digMs

      // After 2x current dig time, if still not finished and no air update, restart
      const elapsed = performance.now() - startedAt
      if (!finishing && elapsed > (digMs * 2 + 150)) {
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] restarting because elapsed exceeds threshold', {
          elapsed,
          digMs,
          progress,
          restarts
        })
        abortAndRestart()
        if (restarts >= MAX_DIG_RESTARTS) {
          if (DEBUG_DIGGING) console.log('[mineflayer.dig] max restarts reached, stopping dig', {
            restarts,
            position: { x: block.position.x, y: block.position.y, z: block.position.z }
          })
          bot.stopDigging()
        }
        return
      }

      if (progress >= 1 && bot.targetDigBlock) {
        finishing = true
        if (DEBUG_DIGGING) console.log('[mineflayer.dig] send FINISH', {
          position: { x: block.position.x, y: block.position.y, z: block.position.z },
          digMs,
          elapsed,
          underwater: bot.entity.isInWater
        })
        // Keep sending finish each tick until block update confirms air
        bot._client.write('block_dig', {
          status: ACTION.STOP_DESTROY_BLOCK,
          location: bot.targetDigBlock.position,
          face: bot.targetDigFace
        })
      }
    }
    bot.on('physicsTick', physicsTickListener)

    const eventName = `blockUpdate:${block.position}`
    bot.on(eventName, onBlockUpdate)
    if (DEBUG_DIGGING) console.log('[mineflayer.dig] listen', eventName)

    const currentBlock = block

    // Keep the crosshair on the target block while digging to prevent accidental cancellation
    if (forceLook !== 'ignore') {
      const targetCenter = block.position.offset(0.5, 0.5, 0.5)
      lookMaintainInterval = setInterval(() => {
        if (!bot.targetDigBlock) return
        // Fire-and-forget; if another module moved the view, reacquire the target.
        bot.lookAt(targetCenter, true).catch(() => {})
      }, 150)
    }
    bot.stopDigging = () => {
      if (!bot.targetDigBlock) return
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] stopDigging', { current: bot.targetDigBlock.position })

      // Replicate the odd vanilla cancellation face value.
      // When the cancellation is because of a new dig request on another block it's the same as the new dig start face. In all other cases it's 0.
      const stoppedBecauseOfNewDigRequest = !currentBlock.position.equals(bot.targetDigBlock.position)
      const cancellationDiggingFace = !stoppedBecauseOfNewDigRequest ? bot.targetDigFace : 0

      bot.removeListener(eventName, onBlockUpdate)
      clearInterval(swingInterval)
      clearTimeout(waitTimeout)
      clearInterval(lookMaintainInterval)
      if (physicsTickListener) bot.removeListener('physicsTick', physicsTickListener)
      swingInterval = null
      waitTimeout = null
      lookMaintainInterval = null
      bot._client.write('block_dig', {
        status: ACTION.ABORT_DESTROY_BLOCK,
        location: bot.targetDigBlock.position,
        face: cancellationDiggingFace
      })
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] stopDigging invoked', {
        reason: stoppedBecauseOfNewDigRequest ? 'newDigRequest' : 'external',
        cancellationDiggingFace,
        restarts,
        lastProgress: progress,
        lastElapsed: performance.now() - startedAt,
        underwater: bot.entity.isInWater
      })
      const block = bot.targetDigBlock
      bot.targetDigBlock = null
      bot.targetDigFace = null
      bot.lastDigTime = performance.now()
      bot.emit('diggingAborted', block)
      bot.stopDigging = noop
      diggingTask.cancel(new Error('Digging aborted'))
    }

    function onBlockUpdate (oldBlock, newBlock) {
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] blockUpdate', { newType: newBlock?.type, pos: block.position })
      // vanilla server never actually interrupt digging, but some server send block update when you start digging
      // so ignore block update if not air
      // All block update listeners receive (null, null) when the world is unloaded. So newBlock can be null.
      if (newBlock?.type !== 0) return
      if (DEBUG_DIGGING) console.log('[mineflayer.dig] block became air, completing dig', {
        position: { x: block.position.x, y: block.position.y, z: block.position.z },
        restarts,
        elapsed: performance.now() - startedAt
      })
      bot.removeListener(eventName, onBlockUpdate)
      clearInterval(swingInterval)
      clearTimeout(waitTimeout)
      clearInterval(lookMaintainInterval)
      if (physicsTickListener) bot.removeListener('physicsTick', physicsTickListener)
      swingInterval = null
      waitTimeout = null
      lookMaintainInterval = null
      bot.targetDigBlock = null
      bot.targetDigFace = null
      bot.lastDigTime = performance.now()
      bot.emit('diggingCompleted', newBlock)
      diggingTask.finish()
    }

    if (DEBUG_DIGGING) console.log('[mineflayer.dig] awaiting dig promise')
    await diggingTask.promise
    if (DEBUG_DIGGING) console.log('[mineflayer.dig] dig promise resolved')
    // The task only finishes on blockUpdate -> air for THIS position (the
    // abort/timeout paths reject) — resolution here IS server corroboration.
    return {
      serverConfirmed: true,
      reason: 'block_update_to_air',
      position: block.position,
      elapsedMs: performance.now() - digStartedAt
    }
  }

  bot.on('death', () => {
    // NOTE: this used to removeAllListeners('diggingAborted'/'diggingCompleted'),
    // which silently destroyed EVERY consumer's dig listeners on first death
    // (removeAllListeners takes no listener argument — it wipes the event).
    // Consumers own their listener lifecycles; dying just stops the dig.
    // (upstream #3835) a throwing stopDigging must never escape the death
    // handler — an uncaught throw here would crash the process.
    try {
      bot.stopDigging()
    } catch (_) {}
  })

  function canDigBlock (block) {
    return (
      block &&
      block.diggable &&
      block.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.65, 0)) <= 5.1
    )
  }

  // Vanilla applies the in-water /5 dig multiplier only when the player's
  // EYES are in the fluid (Entity#isEyeInFluid), not when the bounding box
  // merely touches water. entity.isInWater is box-based: a surface float with
  // wet feet and DRY eyes predicted 28150 ms where the server needed ~5650
  // (F24 m5, rig-measured) — honest but 2.3-5x slow, every finish wasted.
  // Compute the vanilla predicate from the replicated world; fall back to the
  // box flag whenever the eye cell cannot be resolved (unloaded chunk, rigs).
  function eyesInWater () {
    try {
      const eyePos = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
      const eyeBlock = bot.world?.getBlock(eyePos.floored())
      if (!eyeBlock) return bot.entity.isInWater === true
      const props = typeof eyeBlock.getProperties === 'function' ? (eyeBlock.getProperties() || {}) : {}
      const waterlogged = props.waterlogged === true || props.waterlogged === 'true'
      const isWaterBlock = eyeBlock.name === 'water' || eyeBlock.name === 'flowing_water'
      if (!isWaterBlock && !waterlogged) return false
      // Fluid surface height inside the cell: sources and waterlogged blocks
      // fill 8/9 of it; flowing level L fills (8-L)/9; falling water
      // (level >= 8) fills the whole block.
      let height = 8 / 9
      if (isWaterBlock && !waterlogged) {
        let level = props.level
        if (typeof level === 'string') level = parseInt(level, 10)
        if (!Number.isFinite(level)) level = typeof eyeBlock.metadata === 'number' ? eyeBlock.metadata : 0
        if (level >= 8) height = 1
        else if (level > 0) height = (8 - level) / 9
      }
      const eyeFrac = eyePos.y - Math.floor(eyePos.y)
      return eyeFrac < height
    } catch {
      return bot.entity.isInWater === true
    }
  }

  function digTime (block) {
    let type = null
    let enchantments = []

    // Retrieve currently held item ID and active enchantments from heldItem
    const currentlyHeldItem = bot.heldItem
    if (currentlyHeldItem) {
      type = currentlyHeldItem.type
      enchantments = currentlyHeldItem.enchants
    }

    // Append helmet enchantments (because Aqua Affinity actually affects dig speed)
    const headEquipmentSlot = bot.getEquipmentDestSlot('head')
    const headEquippedItem = bot.inventory.slots[headEquipmentSlot]
    if (headEquippedItem) {
      const helmetEnchantments = headEquippedItem.enchants
      enchantments = enchantments.concat(helmetEnchantments)
    }

    const creative = bot.game.gameMode === 'creative'
    return block.digTime(
      type,
      creative,
      eyesInWater(),
      !bot.entity.onGround,
      enchantments,
      bot.entity.effects
    )
  }

  bot._getBlockAtEyeLevel = () => bot.entity.position && bot.blockAt(bot.entity.position.offset(0, bot.entity.eyeHeight, 0))
  bot.dig = dig
  bot.stopDigging = noop
  bot.canDigBlock = canDigBlock
  bot.digTime = digTime
  bot.eyesInWater = eyesInWater
}

function noop (err) {
  if (err) throw err
}
