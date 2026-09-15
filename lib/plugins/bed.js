const { Vec3 } = require('vec3')

module.exports = inject
module.exports.bedBlockNames = bedBlockNames
module.exports.hasBedStateShape = hasBedStateShape

const CARDINAL_DIRECTIONS = ['south', 'west', 'north', 'east']

// A bed is recognised by its DATA SHAPE, never by its name: every sleepable
// block (vanilla BedBlock and, since 26.3, StrawBedBlock — both extend
// AbstractBedBlock) carries the block-state properties `part` (head / foot)
// and `occupied`. Reading that shape from the registry admits exactly the
// blocks the server treats as beds — the sixteen colour beds on every
// flattened version, plus straw_bed on 26.3+ (which is NOT in the
// #minecraft:beds tag and would never match a name list) — and nothing else.
function hasBedStateShape (states) {
  if (!Array.isArray(states)) return false
  const part = states.find(s => s.name === 'part')
  const occupied = states.find(s => s.name === 'occupied')
  return Boolean(part && occupied && Array.isArray(part.values) && part.values.includes('head') && part.values.includes('foot'))
}

// The legacy (pre-flattening) block table has no per-block states: the same
// shape is read from minecraft-data's legacy id:meta -> flattened-state map
// ("26:0" -> "minecraft:red_bed[part=foot,facing=south,occupied=false]"),
// which is also what prismarine-block uses to give those blocks properties.
function legacyBedBlockIds () {
  const ids = new Set()
  let legacy = null
  try { legacy = require('minecraft-data').legacy?.pc?.blocks ?? null } catch { legacy = null }
  if (!legacy) return ids
  for (const [idmeta, flattened] of Object.entries(legacy)) {
    if (/\[[^\]]*\bpart=(head|foot)\b[^\]]*\]/.test(flattened) && /\boccupied=(true|false)\b/.test(flattened)) {
      ids.add(Number(idmeta.split(':')[0]))
    }
  }
  return ids
}

// The set of block names the registry's data shape admits as beds.
function bedBlockNames (registry) {
  const names = new Set()
  const blocks = registry?.blocksArray ?? []
  for (const block of blocks) {
    if (hasBedStateShape(block.states)) names.add(block.name)
  }
  if (names.size === 0 && blocks.length > 0 && !blocks.some(b => Array.isArray(b.states) && b.states.length > 0)) {
    // No block carries states at all: the metadata era — read the legacy shape table.
    const ids = legacyBedBlockIds()
    for (const block of blocks) if (ids.has(block.id)) names.add(block.name)
  }
  return names
}

function inject (bot) {
  bot.isSleeping = false

  let beds = null
  function isABed (block) {
    if (!block || typeof block.name !== 'string') return false
    if (beds === null) beds = bedBlockNames(bot.registry)
    return beds.has(block.name)
  }

  function parseBedMetadata (bedBlock) {
    const metadata = {
      part: false, // true: head, false: foot
      occupied: 0,
      facing: 0, // 0: south, 1: west, 2: north, 3 east
      headOffset: new Vec3(0, 0, 1)
    }

    // The block's own decoded properties (prismarine-block reads them from the
    // same registry state shape the bed predicate admits) name the three bed
    // properties directly, whatever order a block declares them in.
    let props = null
    try { props = typeof bedBlock.getProperties === 'function' ? bedBlock.getProperties() : null } catch { props = null }
    if (props && (props.part === 'head' || props.part === 'foot') && typeof props.facing === 'string' && CARDINAL_DIRECTIONS.includes(props.facing)) {
      metadata.part = props.part === 'head'
      metadata.occupied = props.occupied === true || props.occupied === 'true'
      metadata.facing = CARDINAL_DIRECTIONS.indexOf(props.facing)
      const offsets = { south: [0, 1], west: [-1, 0], north: [0, -1], east: [1, 0] }
      metadata.headOffset.set(offsets[props.facing][0], 0, offsets[props.facing][1])
    } else if (bot.supportFeature('blockStateId')) {
      const state = bedBlock.stateId - bot.registry.blocksByStateId[bedBlock.stateId].minStateId
      const bitMetadata = state.toString(2).padStart(4, '0') // FACING (first 2 bits), PART (3rd bit), OCCUPIED (4th bit)
      metadata.part = bitMetadata[3] === '0'
      metadata.occupied = bitMetadata[2] === '0'

      switch (bitMetadata.slice(0, 2)) {
        case '00':
          metadata.facing = 2
          metadata.headOffset.set(0, 0, -1)
          break
        case '10':
          metadata.facing = 1
          metadata.headOffset.set(-1, 0, 0)
          break
        case '11':
          metadata.facing = 3
          metadata.headOffset.set(1, 0, 0)
      }
    } else if (bot.supportFeature('blockMetadata')) {
      const bitMetadata = bedBlock.metadata.toString(2).padStart(4, '0') // PART (1st bit), OCCUPIED (2nd bit), FACING (last 2 bits)
      metadata.part = bitMetadata[0] === '1'
      metadata.occupied = bitMetadata[1] === '1'

      switch (bitMetadata.slice(2, 4)) {
        case '01':
          metadata.facing = 1
          metadata.headOffset.set(-1, 0, 0)
          break
        case '10':
          metadata.facing = 2
          metadata.headOffset.set(0, 0, -1)
          break
        case '11':
          metadata.facing = 3
          metadata.headOffset.set(1, 0, 0)
      }
    }

    return metadata
  }

  async function wake () {
    if (!bot.isSleeping) {
      throw new Error('already awake')
    } else {
      bot._client.write('entity_action', {
        entityId: bot.entity.id,
        actionId: 2,
        jumpBoost: 0
      })
    }
  }

  async function sleep (bedBlock) {
    const thunderstorm = bot.isRaining && (bot.thunderState > 0)
    if (!thunderstorm && !(bot.time.timeOfDay >= 12541 && bot.time.timeOfDay <= 23458)) {
      throw new Error("it's not night and it's not a thunderstorm")
    } else if (bot.isSleeping) {
      throw new Error('already sleeping')
    } else if (!isABed(bedBlock)) {
      throw new Error('wrong block : not a bed block')
    } else {
      const botPos = bot.entity.position.floored()
      const metadata = parseBedMetadata(bedBlock)
      let headPoint = bedBlock.position

      if (metadata.occupied) {
        throw new Error('the bed is occupied')
      }

      if (!metadata.part) { // Is foot
        const upperBlock = bot.blockAt(bedBlock.position.plus(metadata.headOffset))

        if (isABed(upperBlock)) {
          headPoint = upperBlock.position
        } else {
          const lowerBlock = bot.blockAt(bedBlock.position.plus(metadata.headOffset.scaled(-1)))

          if (isABed(lowerBlock)) {
            // If there are 2 foot parts, minecraft only lets you sleep if you click on the lower one
            headPoint = bedBlock.position
            bedBlock = lowerBlock
          } else {
            throw new Error("there's only half bed")
          }
        }
      }

      if (!bot.canDigBlock(bedBlock)) {
        throw new Error('cant click the bed')
      }

      const clickRange = [2, -3, -3, 2] // [south, west, north, east]
      const monsterRange = [7, -8, -8, 7]
      const oppositeCardinal = (metadata.facing + 2) % CARDINAL_DIRECTIONS.length

      if (clickRange[oppositeCardinal] < 0) {
        clickRange[oppositeCardinal]--
      } else {
        clickRange[oppositeCardinal]++
      }

      const nwClickCorner = headPoint.offset(clickRange[1], -2, clickRange[2]) // North-West lower corner
      const seClickCorner = headPoint.offset(clickRange[3], 2, clickRange[0]) // South-East upper corner
      if (botPos.x > seClickCorner.x || botPos.x < nwClickCorner.x || botPos.y > seClickCorner.y || botPos.y < nwClickCorner.y || botPos.z > seClickCorner.z || botPos.z < nwClickCorner.z) {
        throw new Error('the bed is too far')
      }

      if (bot.game.gameMode !== 'creative' || bot.supportFeature('creativeSleepNearMobs')) { // If in creative mode the bot should be able to sleep even if there are monster nearby (starting in 1.13)
        const nwMonsterCorner = headPoint.offset(monsterRange[1], -6, monsterRange[2]) // North-West lower corner
        const seMonsterCorner = headPoint.offset(monsterRange[3], 4, monsterRange[0]) // South-East upper corner

        for (const key of Object.keys(bot.entities)) {
          const entity = bot.entities[key]
          if (entity.kind === 'Hostile mobs') {
            const entityPos = entity.position.floored()
            if (entityPos.x <= seMonsterCorner.x && entityPos.x >= nwMonsterCorner.x && entityPos.y <= seMonsterCorner.y && entityPos.y >= nwMonsterCorner.y && entityPos.z <= seMonsterCorner.z && entityPos.z >= nwMonsterCorner.z) {
              throw new Error('there are monsters nearby')
            }
          }
        }
      }

      // We need to register the listener before actually going to sleep to avoid race conditions
      const waitingPromise = waitUntilSleep()
      bot.activateBlock(bedBlock)
      await waitingPromise
    }
  }

  async function waitUntilSleep () {
    return new Promise((resolve, reject) => {
      const timeoutForSleep = setTimeout(() => {
        reject(new Error('bot is not sleeping'))
      }, 3000)

      bot.once('sleep', () => {
        clearTimeout(timeoutForSleep)
        resolve()
      })
    })
  }

  bot._client.on('game_state_change', (packet) => {
    if (packet.reason === 0 || packet.reason === 'no_respawn_block_available') {
      // occurs when you can't spawn in your bed and your spawn point gets reset
      bot.emit('spawnReset')
    }
  })

  bot.on('entitySleep', (entity) => {
    if (entity === bot.entity) {
      bot.isSleeping = true
      bot.emit('sleep')
    }
  })

  bot.on('entityWake', (entity) => {
    if (entity === bot.entity) {
      bot.isSleeping = false
      bot.emit('wake')
    }
  })

  bot.parseBedMetadata = parseBedMetadata
  bot.wake = wake
  bot.sleep = sleep
  bot.isABed = isABed
}
