const { Vec3 } = require('vec3')
const { is264Release } = require('../version')
const conv = require('../conversions')
const mojangson = require('mojangson')
// These values are only accurate for versions 1.14 and above (crouch hitbox changes)
// Todo: hitbox sizes for sleeping, swimming/crawling, and flying with elytra
const PLAYER_HEIGHT = 1.8
const CROUCH_HEIGHT = 1.5
const PLAYER_WIDTH = 0.6
const PLAYER_EYEHEIGHT = 1.62
const CROUCH_EYEHEIGHT = 1.27

module.exports = inject

const animationEvents = {
  0: 'entitySwingArm',
  1: 'entityHurt',
  2: 'entityWake',
  3: 'entityEat',
  4: 'entityCriticalEffect',
  5: 'entityMagicCriticalEffect'
}

// 26.3: ClientboundAnimatePacket lost the swings (they travel on
// swing_animation), so WAKE_UP = 0, CRITICAL_HIT = 1, MAGIC_CRITICAL_HIT = 2.
const animationEventsWithoutSwings = {
  0: 'entityWake',
  1: 'entityCriticalEffect',
  2: 'entityMagicCriticalEffect'
}

const swingHands = { 0: 'right', 1: 'left' } // InteractionHand MAIN_HAND = 0, OFF_HAND = 1

const entityStatusEvents = {
  2: 'entityHurt',
  3: 'entityDead',
  6: 'entityTaming',
  7: 'entityTamed',
  8: 'entityShakingOffWater',
  10: 'entityEatingGrass',
  55: 'entityHandSwap'
}

// Vec3.xRot/yRot use float radians and Mth's nearest sample in a 65536-entry sine table.
function rotationComponents (degrees) {
  const radians = Math.fround(conv.toRadians(Math.fround(degrees)))
  const index = Math.round(Math.abs(radians) * (65536 / (2 * Math.PI)))
  function sineAt (index) {
    const phase = index & 0xffff
    return phase % 32768 === 0 ? 0 : Math.fround(Math.sin(phase * (2 * Math.PI / 65536)))
  }
  return { sin: (radians < 0 ? -1 : 1) * sineAt(index), cos: sineAt(index + 16384) }
}

function applyTeleport (entity, packet) {
  const { flags } = packet
  const oldYaw = Math.fround(conv.toNotchianYaw(entity.yaw))
  const oldPitch = Math.fround(conv.toNotchianPitch(entity.pitch))
  const yaw = Math.fround(packet.yaw + (flags.yaw ? oldYaw : 0))
  const pitch = Math.max(-90, Math.min(90, Math.fround(packet.pitch + (flags.pitch ? oldPitch : 0))))
  let { x, y, z } = entity.velocity
  if (flags.yawDelta) {
    // ROTATE_DELTA rotates the old motion about X then Y, before adding any relative axes.
    const pitchChange = rotationComponents(oldPitch - pitch)
    const yawChange = rotationComponents(oldYaw - yaw)
    const pitchedZ = z * pitchChange.cos - y * pitchChange.sin
    y = y * pitchChange.cos + z * pitchChange.sin
    z = pitchedZ * yawChange.cos - x * yawChange.sin
    x = x * yawChange.cos + pitchedZ * yawChange.sin
  }
  entity.velocity.set(packet.dx + (flags.dx ? x : 0), packet.dy + (flags.dy ? y : 0), packet.dz + (flags.dz ? z : 0))
  entity.position.set(
    packet.x + (flags.x ? entity.position.x : 0),
    packet.y + (flags.y ? entity.position.y : 0),
    packet.z + (flags.z ? entity.position.z : 0)
  )
  entity.yaw = conv.fromNotchianYaw(yaw)
  entity.pitch = conv.fromNotchianPitch(pitch)
  entity.onGround = packet.onGround
}

function inject (bot) {
  const { mobs } = bot.registry
  function velocityDecoder (packetName) {
    const fields = bot.registry.protocol?.play.toClient.types[packetName]?.[1]
    const packed = fields?.find(field => field.name === 'velocity')?.type === 'lpVec3'
    return packed ? value => value : conv.fromNotchVelocity
  }
  const spawnVelocity = velocityDecoder('packet_spawn_entity')
  const motionVelocity = velocityDecoder('packet_entity_velocity')
  const Entity = require('prismarine-entity')(bot.version)
  const Item = require('prismarine-item')(bot.version)
  const ChatMessage = require('prismarine-chat')(bot.registry)

  // ONLY 1.17 has this destroy_entity packet which is the same thing as entity_destroy packet except the entity is singular
  // 1.17.1 reverted this change so this is just a simpler fix
  bot._client.on('destroy_entity', (packet) => {
    bot._client.emit('entity_destroy', { entityIds: [packet.entityId] })
  })

  bot.findPlayer = bot.findPlayers = (filter) => {
    const filterFn = (entity) => {
      if (entity.type !== 'player') return false
      if (filter === null) return true
      if (typeof filter === 'object' && filter instanceof RegExp) {
        return entity.username.search(filter) !== -1
      } else if (typeof filter === 'function') {
        return filter(entity)
      } else if (typeof filter === 'string') {
        return entity.username.toLowerCase() === filter.toLowerCase()
      }
      return false
    }
    const resultSet = Object.values(bot.entities)
      .filter(filterFn)

    if (typeof filter === 'string') {
      switch (resultSet.length) {
        case 0:
          return null
        case 1:
          return resultSet[0]
        default:
          return resultSet
      }
    }
    return resultSet
  }

  bot.players = {}
  bot.uuidToUsername = {}
  bot.entities = {}

  bot._playerFromUUID = (uuid) => Object.values(bot.players).find(player => player.uuid === uuid)

  bot.nearestEntity = (match = (entity) => { return true }) => {
    let best = null
    let bestDistance = Number.MAX_VALUE

    for (const entity of Object.values(bot.entities)) {
      if (entity === bot.entity || !match(entity)) {
        continue
      }

      const dist = bot.entity.position.distanceSquared(entity.position)
      if (dist < bestDistance) {
        best = entity
        bestDistance = dist
      }
    }

    return best
  }

  // Reset list of players and entities on login
  bot._client.on('login', (packet) => {
    bot.players = {}
    bot.uuidToUsername = {}
    bot.entities = {}
    // login
    bot.entity = fetchEntity(packet.entityId)
    bot.username = bot._client.username
    bot.entity.username = bot._client.username
    bot.entity.type = 'player'
    bot.entity.name = 'player'
    bot.entity.height = PLAYER_HEIGHT
    bot.entity.width = PLAYER_WIDTH
    bot.entity.eyeHeight = PLAYER_EYEHEIGHT
  })

  bot._client.on('entity_equipment', (packet) => {
    // entity equipment
    const entity = fetchEntity(packet.entityId)
    if (packet.equipments !== undefined) {
      packet.equipments.forEach(equipment => entity.setEquipment(equipment.slot, equipment.item ? Item.fromNotch(equipment.item) : null))
    } else {
      entity.setEquipment(packet.slot, packet.item ? Item.fromNotch(packet.item) : null)
    }
    bot.emit('entityEquip', entity)
  })

  bot._client.on('bed', (packet) => {
    // use bed
    const entity = fetchEntity(packet.entityId)
    entity.position.set(packet.location.x, packet.location.y, packet.location.z)
    bot.emit('entitySleep', entity)
  })

  const animationTable = bot.supportFeature('swingAnimationPacket') ? animationEventsWithoutSwings : animationEvents
  bot._client.on('animation', (packet) => {
    // animation
    const entity = fetchEntity(packet.entityId)
    const eventName = animationTable[packet.animation]
    if (eventName) bot.emit(eventName, entity)
  })

  bot._client.on('swing_animation', (packet) => {
    // 26.3: an arm swing with the hand and the item's animation (none / whack / stab + duration)
    const entity = fetchEntity(packet.entityId)
    bot.emit('entitySwingArm', entity, {
      hand: swingHands[packet.hand] ?? packet.hand,
      type: packet.animation?.type,
      duration: packet.animation?.duration
    })
  })

  bot.on('entityCrouch', (entity) => {
    entity.eyeHeight = CROUCH_EYEHEIGHT
    entity.height = CROUCH_HEIGHT
  })

  bot.on('entityUncrouch', (entity) => {
    entity.eyeHeight = PLAYER_EYEHEIGHT
    entity.height = PLAYER_HEIGHT
  })

  bot._client.on('collect', (packet) => {
    // collect item
    const collector = fetchEntity(packet.collectorEntityId)
    const collected = fetchEntity(packet.collectedEntityId)
    bot.emit('playerCollect', collector, collected)
  })

  // What is internalId?
  const entityDataByInternalId = Object.fromEntries(bot.registry.entitiesArray.map((e) => [e.internalId, e]))

  function setEntityData (entity, type, entityData) {
    entityData ??= entityDataByInternalId[type]
    if (entityData) {
      entity.type = entityData.type || 'object'
      entity.displayName = entityData.displayName
      entity.entityType = entityData.id
      entity.name = entityData.name
      entity.kind = entityData.category
      entity.height = entityData.height
      entity.width = entityData.width
    } else {
      // unknown entity
      entity.type = 'other'
      entity.entityType = type
      entity.displayName = 'unknown'
      entity.name = 'unknown'
      entity.kind = 'unknown'
    }
  }

  function updateEntityPos (entity, pos) {
    if (bot.supportFeature('fixedPointPosition')) {
      entity.position.set(pos.x / 32, pos.y / 32, pos.z / 32)
    } else if (bot.supportFeature('doublePosition')) {
      entity.position.set(pos.x, pos.y, pos.z)
    }
    entity.yaw = conv.fromNotchianYawByte(pos.yaw)
    entity.pitch = conv.fromNotchianPitchByte(pos.pitch)
  }

  function addNewPlayer (entityId, uuid, pos) {
    const entity = fetchEntity(entityId)
    entity.type = 'player'
    entity.name = 'player'
    entity.username = bot.uuidToUsername[uuid]
    entity.uuid = uuid
    updateEntityPos(entity, pos)
    entity.eyeHeight = PLAYER_EYEHEIGHT
    entity.height = PLAYER_HEIGHT
    entity.width = PLAYER_WIDTH
    if (bot.players[entity.username] !== undefined && !bot.players[entity.username].entity) {
      bot.players[entity.username].entity = entity
    }
    return entity
  }

  function addNewNonPlayer (entityId, uuid, entityType, pos) {
    const entity = fetchEntity(entityId)
    const entityData = bot.registry.entities[entityType]
    setEntityData(entity, entityType, entityData)
    updateEntityPos(entity, pos)
    entity.uuid = uuid
    return entity
  }

  bot._client.on('named_entity_spawn', (packet) => {
    // in case player_info packet was not sent before named_entity_spawn : ignore named_entity_spawn (see #213)
    if (packet.playerUUID in bot.uuidToUsername) {
      // spawn named entity
      const entity = addNewPlayer(packet.entityId, packet.playerUUID, packet, packet.metadata)
      entity.dataBlobs = packet.data // this field doesn't appear to be listed on any version
      entity.metadata = parseMetadata(packet.metadata, entity.metadata) // 1.8
      bot.emit('entitySpawn', entity)
    }
  })

  // spawn object/vehicle on versions < 1.19, on versions > 1.19 handles all non-player entities
  // on versions >= 1.20.2, this also handles player entities
  bot._client.on('spawn_entity', (packet) => {
    const entityData = entityDataByInternalId[packet.type]
    const entity = entityData?.type === 'player'
      ? addNewPlayer(packet.entityId, packet.objectUUID, packet)
      : addNewNonPlayer(packet.entityId, packet.objectUUID, packet.type, packet)
    // 1.8 omits velocity when objectData is 0
    if (packet.velocity) {
      entity.velocity.update(spawnVelocity(packet.velocity))
    }
    bot.emit('entitySpawn', entity)
  })

  // spawn_entity_experience_orb packet was removed in 1.21.5+
  // XP orbs are now handled through the general spawn_entity packet
  bot._client.on('spawn_entity_experience_orb', (packet) => {
    const entity = fetchEntity(packet.entityId)
    entity.type = 'orb'
    entity.name = 'experience_orb'
    entity.width = 0.5
    entity.height = 0.5

    if (bot.supportFeature('fixedPointPosition')) {
      entity.position.set(packet.x / 32, packet.y / 32, packet.z / 32)
    } else if (bot.supportFeature('doublePosition')) {
      entity.position.set(packet.x, packet.y, packet.z)
    }

    entity.count = packet.count
    bot.emit('entitySpawn', entity)
  })

  // This packet is removed since 1.19 and merged into spawn_entity
  bot._client.on('spawn_entity_living', (packet) => {
    // spawn mob
    const entity = fetchEntity(packet.entityId)
    entity.type = 'mob'
    entity.uuid = packet.entityUUID
    const entityData = mobs[packet.type]

    setEntityData(entity, packet.type, entityData)

    if (bot.supportFeature('fixedPointPosition')) {
      entity.position.set(packet.x / 32, packet.y / 32, packet.z / 32)
    } else if (bot.supportFeature('doublePosition')) {
      entity.position.set(packet.x, packet.y, packet.z)
    }

    entity.yaw = conv.fromNotchianYawByte(packet.yaw)
    entity.pitch = conv.fromNotchianPitchByte(packet.pitch)
    entity.headPitch = conv.fromNotchianPitchByte(packet.headPitch)
    const notchVel = new Vec3(packet.velocity.x, packet.velocity.y, packet.velocity.z)
    entity.velocity.update(conv.fromNotchVelocity(notchVel))
    entity.metadata = parseMetadata(packet.metadata, entity.metadata)

    bot.emit('entitySpawn', entity)
  })

  if (is264Release(bot.version)) {
    bot._client.on('add_entity_motion', ({ entityId, velocity }) => {
      const entity = bot.entities[entityId]
      if (entity) entity.velocity.translate(velocity.x, velocity.y, velocity.z)
    })
  }

  bot._client.on('entity_velocity', (packet) => {
    const entity = fetchEntity(packet.entityId)
    entity.velocity.update(motionVelocity(packet.velocity))
  })

  bot._client.on('entity_destroy', (packet) => {
    // destroy entity
    packet.entityIds.forEach((id) => {
      const entity = fetchEntity(id)
      bot.emit('entityGone', entity)
      entity.isValid = false
      if (entity.username && bot.players[entity.username]) {
        bot.players[entity.username].entity = null
      }
      delete bot.entities[id]
    })
  })

  // Mounted entities (passengers) receive no movement packets of their own:
  // the server only moves the vehicle, and clients are expected to derive
  // rider positions from the set_passengers linkage. Without this, a
  // passenger's model position goes stale at its mount point while the
  // vehicle (and the real entity) rides away. Derive passenger positions
  // from the vehicle on every vehicle position update, recursively
  // (entities stack: player on donkey on boat).
  // Y attachment: minecraft-data ships no per-entity mount offsets, so use
  // vanilla's generic Entity#getMountedYOffset (0.75 * vehicle height) as
  // the estimate; x/z always match the vehicle exactly.
  function updatePassengerPositions (vehicle, seen) {
    if (!vehicle.passengers || vehicle.passengers.length === 0) return
    if (!seen) seen = new Set([vehicle.id])
    const yOffset = (vehicle.height ?? 0) * 0.75
    for (const passenger of vehicle.passengers) {
      if (seen.has(passenger.id)) continue // guard against cyclic linkage from bad packets
      seen.add(passenger.id)
      passenger.position.set(vehicle.position.x, vehicle.position.y + yOffset, vehicle.position.z)
      bot.emit('entityMoved', passenger)
      updatePassengerPositions(passenger, seen)
    }
  }
  // Shared with the vehicle_control plugin: a clientbound vehicle_move
  // rubber-band moves the vehicle without any normal entity-move packet, so
  // the rejection handler needs the same passenger sync applied there too.
  bot._updatePassengerPositions = updatePassengerPositions

  // 26.3: rel_entity_move / entity_move_look carry a VecDelta. Linear = one
  // i16 triple; stepped = N x {ticks, i16 triple} where every step is relative
  // to the previous one (VecDelta.Stepped.decode re-bases the codec per step),
  // so the entity ends up at the sum of the steps. Units stay 1/4096 block.
  function applyVecDelta (entity, delta) {
    let dX = 0
    let dY = 0
    let dZ = 0
    if (Array.isArray(delta.steps)) {
      for (const step of delta.steps) {
        dX += step.dX
        dY += step.dY
        dZ += step.dZ
      }
    } else {
      dX = delta.dX
      dY = delta.dY
      dZ = delta.dZ
    }
    entity.position.translate(dX / (128 * 32), dY / (128 * 32), dZ / (128 * 32))
  }

  function decodeDeltaAxis (base, delta) {
    return delta === 0 ? base : (Math.round(base * 4096) + delta) / 4096
  }

  function applyRelativeMove (entity, packet) {
    if (is264Release(bot.version)) {
      const position = entity.position
      for (const step of packet.delta.steps ?? [packet.delta]) {
        position.set(decodeDeltaAxis(position.x, step.dX), decodeDeltaAxis(position.y, step.dY), decodeDeltaAxis(position.z, step.dZ))
      }
      entity.onGround = packet.delta.onGround
    } else if (bot.supportFeature('moveEntityUsesVecDelta')) {
      applyVecDelta(entity, packet.delta)
    } else if (bot.supportFeature('fixedPointDelta')) {
      entity.position.translate(packet.dX / 32, packet.dY / 32, packet.dZ / 32)
    } else if (bot.supportFeature('fixedPointDelta128')) {
      entity.position.translate(packet.dX / (128 * 32), packet.dY / (128 * 32), packet.dZ / (128 * 32))
    }
  }

  bot._client.on('rel_entity_move', (packet) => {
    // entity relative move
    const entity = fetchEntity(packet.entityId)
    applyRelativeMove(entity, packet)
    bot.emit('entityMoved', entity)
    updatePassengerPositions(entity)
  })

  bot._client.on('entity_look', (packet) => {
    // entity look
    const entity = fetchEntity(packet.entityId)
    entity.yaw = conv.fromNotchianYawByte(packet.yaw)
    entity.pitch = conv.fromNotchianPitchByte(packet.pitch)
    bot.emit('entityMoved', entity)
  })

  bot._client.on('entity_move_look', (packet) => {
    // entity look and relative move
    const entity = fetchEntity(packet.entityId)
    applyRelativeMove(entity, packet)
    entity.yaw = conv.fromNotchianYawByte(packet.yaw)
    entity.pitch = conv.fromNotchianPitchByte(packet.pitch)
    bot.emit('entityMoved', entity)
    updatePassengerPositions(entity)
  })

  bot._client.on('entity_teleport', (packet) => {
    // entity teleport
    const entity = fetchEntity(packet.entityId)
    if (is264Release(bot.version)) {
      applyTeleport(entity, packet)
    } else {
      if (bot.supportFeature('fixedPointPosition')) {
        entity.position.set(packet.x / 32, packet.y / 32, packet.z / 32)
      }
      if (bot.supportFeature('doublePosition')) {
        entity.position.set(packet.x, packet.y, packet.z)
      }
      entity.yaw = conv.fromNotchianYawByte(packet.yaw)
      entity.pitch = conv.fromNotchianPitchByte(packet.pitch)
    }
    bot.emit('entityMoved', entity)
    updatePassengerPositions(entity)
  })

  // 1.21.3 - merges the packets above
  bot._client.on('sync_entity_position', (packet) => {
    const entity = fetchEntity(packet.entityId)
    if (bot.supportFeature('entityPositionSyncUsesPath')) {
      // 26.3: a PositionPath replaces position + velocity. Linear carries the
      // end position; stepped carries the interpolation steps and its end
      // position is the last step (PositionPath.Stepped.endPosition). No
      // velocity is on the wire any more, so entity.velocity is left alone.
      const path = packet.position
      const end = path.pathType === 'stepped' ? path.path[path.path.length - 1]?.position : path.path
      if (end) entity.position.set(end.x, end.y, end.z)
    } else {
      entity.position.set(packet.x, packet.y, packet.z)
      entity.velocity.set(packet.dx, packet.dy, packet.dz)
    }
    entity.yaw = conv.fromNotchianYaw(packet.yaw)
    entity.pitch = conv.fromNotchianPitch(packet.pitch)
    if (is264Release(bot.version)) {
      entity.headYaw = conv.fromNotchianYaw(packet.headYaw)
      entity.onGround = packet.onGround
    }
    bot.emit('entityMoved', entity)
    updatePassengerPositions(entity)
  })

  bot._client.on('entity_head_rotation', (packet) => {
    // entity head look
    const entity = fetchEntity(packet.entityId)
    entity.headYaw = conv.fromNotchianYawByte(packet.headYaw)
    bot.emit('entityMoved', entity)
  })

  bot._client.on('entity_status', (packet) => {
    // entity status
    const entity = fetchEntity(packet.entityId)
    const eventName = entityStatusEvents[packet.entityStatus]

    if (eventName === 'entityHandSwap' && entity.equipment) {
      [entity.equipment[0], entity.equipment[1]] = [entity.equipment[1], entity.equipment[0]]
      entity.heldItem = entity.equipment[0] // Update held item like prismarine-entity does upon equipment updates
    }

    if (eventName) bot.emit(eventName, entity)
  })

  bot._client.on('damage_event', (packet) => { // 1.20+
    const entity = bot.entities[packet.entityId]
    if (!entity) return // damage for an entity we don't track (despawned or never spawned)
    const source = packet.sourceCauseId > 0 ? (bot.entities[packet.sourceCauseId - 1] ?? null) : null // damage_event : SourceCauseId : The ID + 1 of the entity responsible for the damage, if present. If not present, the value is 0
    bot.emit('entityHurt', entity, source)
  })

  bot._client.on('attach_entity', (packet) => {
    // attach entity
    const entity = fetchEntity(packet.entityId)
    if (packet.vehicleId === -1) {
      const vehicle = entity.vehicle
      delete entity.vehicle
      bot.emit('entityDetach', entity, vehicle)
    } else {
      entity.vehicle = fetchEntity(packet.vehicleId)
      bot.emit('entityAttach', entity, entity.vehicle)
    }
  })

  bot.fireworkRocketDuration = 0
  function setElytraFlyingState (entity, elytraFlying) {
    let startedFlying = false
    if (elytraFlying) {
      startedFlying = !entity.elytraFlying
      entity.elytraFlying = true
    } else if (entity.elytraFlying) {
      entity.elytraFlying = false
    }
    if (bot.fireworkRocketDuration !== 0 && entity.id === bot.entity?.id && !elytraFlying) {
      bot.fireworkRocketDuration = 0
      knownFireworks.clear()
    }

    if (startedFlying) {
      bot.emit('entityElytraFlew', entity)
    }
  }

  const knownFireworks = new Set()
  function handleBotUsedFireworkRocket (fireworkEntityId, fireworkInfo) {
    if (knownFireworks.has(fireworkEntityId)) return
    knownFireworks.add(fireworkEntityId)
    let flightDur = fireworkInfo?.nbtData?.value?.Fireworks?.value?.Flight.value ?? 1
    if (typeof flightDur !== 'number') { flightDur = 1 }
    const baseDuration = 10 * (flightDur + 1)
    const randomDuration = Math.floor(Math.random() * 6) + Math.floor(Math.random() * 7)
    bot.fireworkRocketDuration = baseDuration + randomDuration

    bot.emit('usedFirework', fireworkEntityId)
  }

  let fireworkEntityName
  if (bot.supportFeature('fireworkNamePlural')) {
    fireworkEntityName = 'fireworks_rocket'
  } else if (bot.supportFeature('fireworkNameSingular')) {
    fireworkEntityName = 'firework_rocket'
  }

  let fireworkMetadataIdx
  let fireworkMetadataIsOpt
  if (bot.supportFeature('fireworkMetadataVarInt7')) {
    fireworkMetadataIdx = 7
    fireworkMetadataIsOpt = false
  } else if (bot.supportFeature('fireworkMetadataOptVarInt8')) {
    fireworkMetadataIdx = 8
    fireworkMetadataIsOpt = true
  } else if (bot.supportFeature('fireworkMetadataOptVarInt9')) {
    fireworkMetadataIdx = 9
    fireworkMetadataIsOpt = true
  }
  const hasFireworkSupport = fireworkEntityName !== undefined && fireworkMetadataIdx !== undefined && fireworkMetadataIsOpt !== undefined

  bot._client.on('entity_metadata', (packet) => {
    // entity metadata
    const entity = fetchEntity(packet.entityId)
    const metadata = parseMetadata(packet.metadata, entity.metadata)
    entity.metadata = metadata
    bot.emit('entityUpdate', entity)

    if (bot.supportFeature('mcDataHasEntityMetadata')) {
      const metadataKeys = bot.registry.entitiesByName[entity.name]?.metadataKeys
      const metas = metadataKeys ? Object.fromEntries(packet.metadata.map(e => [metadataKeys[e.key], e.value])) : {}
      if (packet.metadata.some(m => m.type === 'item_stack')) {
        bot.emit('itemDrop', entity)
      }
      if (metas.sleeping_pos || metas.pose === 2) {
        bot.emit('entitySleep', entity)
      }

      if (hasFireworkSupport && fireworkEntityName === entity.name && metas.attached_to_target !== undefined) {
        // fireworkMetadataOptVarInt9 and later is implied by
        // mcDataHasEntityMetadata, so no need to check metadata index and type
        // (eg fireworkMetadataOptVarInt8)
        if (metas.attached_to_target !== 0) {
          const entityId = metas.attached_to_target - 1
          if (entityId === bot.entity?.id) {
            handleBotUsedFireworkRocket(entity.id, metas.fireworks_item)
          }
        }
      }

      if (metas.shared_flags != null) {
        if (bot.supportFeature('hasElytraFlying')) {
          const elytraFlying = metas.shared_flags & 0x80
          setElytraFlyingState(entity, Boolean(elytraFlying))
        }

        if (metas.shared_flags & 2) {
          entity.crouching = true
          bot.emit('entityCrouch', entity)
        } else if (entity.crouching) { // prevent the initial entity_metadata packet from firing off an uncrouch event
          entity.crouching = false
          bot.emit('entityUncrouch', entity)
        }
      }

      // Breathing (formerly in breath.js)
      // Every entity's metadata flows through this handler, but oxygenLevel is
      // bot self-state: only the bot's own air_supply may drive it (same guard
      // the legacy breath.js path has). Without this, any nearby drowning mob's
      // air ticks overwrite the bot's oxygen reading.
      if (metas.air_supply != null && bot.entity && packet.entityId === bot.entity.id) {
        bot.oxygenLevel = Math.round(metas.air_supply / 15)
        bot.emit('breath')
      }
    } else {
      const typeSlot = (bot.supportFeature('itemsAreAlsoBlocks') ? 5 : 6) + (bot.supportFeature('entityMetadataHasLong') ? 1 : 0)
      const slot = packet.metadata.find(e => e.type === typeSlot)
      if (entity.name && (entity.name.toLowerCase() === 'item' || entity.name === 'item_stack') && slot) {
        bot.emit('itemDrop', entity)
      }

      const typePose = bot.supportFeature('entityMetadataHasLong') ? 19 : 18
      const pose = packet.metadata.find(e => e.type === typePose)
      if (pose && pose.value === 2) {
        bot.emit('entitySleep', entity)
      }

      if (hasFireworkSupport && fireworkEntityName === entity.name) {
        const attachedToTarget = packet.metadata.find(e => e.key === fireworkMetadataIdx)
        if (attachedToTarget !== undefined) {
          let entityId
          if (fireworkMetadataIsOpt) {
            if (attachedToTarget.value !== 0) {
              entityId = attachedToTarget.value - 1
            } // else, not attached to an entity
          } else {
            entityId = attachedToTarget.value
          }
          if (entityId !== undefined && entityId === bot.entity?.id) {
            const fireworksItem = packet.metadata.find(e => e.key === (fireworkMetadataIdx - 1))
            handleBotUsedFireworkRocket(entity.id, fireworksItem?.value)
          }
        }
      }

      const bitField = packet.metadata.find(p => p.key === 0)
      if (bitField !== undefined) {
        if (bot.supportFeature('hasElytraFlying')) {
          const elytraFlying = bitField.value & 0x80
          setElytraFlyingState(entity, Boolean(elytraFlying))
        }

        if ((bitField.value & 2) !== 0) {
          entity.crouching = true
          bot.emit('entityCrouch', entity)
        } else if (entity.crouching) { // prevent the initial entity_metadata packet from firing off an uncrouch event
          entity.crouching = false
          bot.emit('entityUncrouch', entity)
        }
      }
    }
  })

  bot._client.on('entity_effect', (packet) => {
    // entity effect
    const entity = fetchEntity(packet.entityId)
    const effect = {
      id: packet.effectId,
      amplifier: packet.amplifier,
      duration: packet.duration
    }
    entity.effects[effect.id] = effect
    bot.emit('entityEffect', entity, effect)
  })

  bot._client.on('remove_entity_effect', (packet) => {
    // remove entity effect
    const entity = fetchEntity(packet.entityId)
    let effect = entity.effects[packet.effectId]
    if (effect) {
      delete entity.effects[effect.id]
    } else {
      // unknown effect
      effect = {
        id: packet.effectId,
        amplifier: -1,
        duration: -1
      }
    }
    bot.emit('entityEffectEnd', entity, effect)
  })

  const updateAttributes = (packet) => {
    const entity = fetchEntity(packet.entityId)
    if (!entity.attributes) entity.attributes = {}
    for (const prop of packet.properties) {
      entity.attributes[prop.key] = {
        value: prop.value,
        modifiers: prop.modifiers
      }
    }
    bot.emit('entityAttributes', entity)
  }
  bot._client.on('update_attributes', updateAttributes) // 1.8
  bot._client.on('entity_update_attributes', updateAttributes) // others

  bot._client.on('spawn_entity_weather', (packet) => {
    // spawn global entity
    const entity = fetchEntity(packet.entityId)
    entity.type = 'global'
    entity.globalType = 'thunderbolt'
    entity.uuid = packet.entityUUID
    entity.position.set(packet.x / 32, packet.y / 32, packet.z / 32)
    bot.emit('entitySpawn', entity)
  })

  bot.on('spawn', () => {
    bot.emit('entitySpawn', bot.entity)
  })

  function handlePlayerInfoBitfield (packet) {
    for (const item of packet.data) {
      let player = bot._playerFromUUID(item.uuid)
      const newPlayer = !player

      if (newPlayer) {
        player = { uuid: item.uuid }
      }

      if (packet.action.add_player) {
        player.username = item.player.name
        player.displayName = new ChatMessage({ text: '', extra: [{ text: item.player.name }] })
        player.skinData = extractSkinInformation(item.player.properties)
      }
      if (packet.action.initialize_chat && item.chatSession) {
        player.chatSession = {
          publicKey: item.chatSession.publicKey,
          sessionUuid: item.chatSession.uuid
        }
      }
      if (packet.action.update_game_mode) {
        player.gamemode = item.gamemode
      }
      if (packet.action.update_listed) {
        player.listed = item.listed
      }
      if (packet.action.update_latency) {
        player.ping = item.latency
      }
      if (packet.action.update_display_name) {
        player.displayName = item.displayName ? ChatMessage.fromNotch(item.displayName) : new ChatMessage({ text: '', extra: [{ text: player.username }] })
      }

      if (newPlayer) {
        if (!player.username) continue // Should be unreachable if add_player is always sent for new players
        bot.players[player.username] = player
        bot.uuidToUsername[player.uuid] = player.username
      }

      const playerEntity = Object.values(bot.entities).find(e => e.type === 'player' && e.username === player.username)
      player.entity = playerEntity

      if (playerEntity === bot.entity) {
        bot.player = player
      }

      if (newPlayer) {
        bot.emit('playerJoined', player)
      } else {
        bot.emit('playerUpdated', player)
      }
    }
  }

  function handlePlayerInfoLegacy (packet) {
    for (const item of packet.data) {
      let player = bot._playerFromUUID(item.uuid)

      switch (packet.action) {
        case 'add_player': {
          const newPlayer = !player
          if (newPlayer) {
            player = bot.players[item.name] = {
              username: item.name,
              uuid: item.uuid
            }
            bot.uuidToUsername[item.uuid] = item.name
          }

          player.ping = item.ping
          player.gamemode = item.gamemode
          player.displayName = item.displayName ? ChatMessage.fromNotch(item.displayName) : new ChatMessage({ text: '', extra: [{ text: item.name }] })
          if (item.properties) {
            player.skinData = extractSkinInformation(item.properties)
          }
          if (item.crypto) {
            player.profileKeys = {
              publicKey: item.crypto.publicKey,
              signature: item.crypto.signature
            }
          }

          const playerEntity = Object.values(bot.entities).find(e => e.type === 'player' && e.username === item.name)
          player.entity = playerEntity
          if (playerEntity === bot.entity) {
            bot.player = player
          }

          if (newPlayer) bot.emit('playerJoined', player)
          else bot.emit('playerUpdated', player)
          break
        }
        case 'update_gamemode': {
          if (player) {
            player.gamemode = item.gamemode
            bot.emit('playerUpdated', player)
          }
          break
        }
        case 'update_latency': {
          if (player) {
            player.ping = item.ping
            bot.emit('playerUpdated', player)
          }
          break
        }
        case 'update_display_name': {
          if (player) {
            player.displayName = item.displayName ? ChatMessage.fromNotch(item.displayName) : new ChatMessage({ text: '', extra: [{ text: player.username }] })
            bot.emit('playerUpdated', player)
          }
          break
        }
        case 'remove_player': {
          if (player) {
            if (player.entity === bot.entity) continue
            player.entity = null
            delete bot.players[player.username]
            delete bot.uuidToUsername[item.uuid]
            bot.emit('playerLeft', player)
          }
          break
        }
      }
    }
  }

  bot._client.on('player_info', bot.supportFeature('playerInfoActionIsBitfield') ? handlePlayerInfoBitfield : handlePlayerInfoLegacy)

  // 1.19.3+ - player(s) leave the game
  bot._client.on('player_remove', (packet) => {
    for (const uuid of packet.players) {
      const player = bot._playerFromUUID(uuid)
      if (!player || player.entity === bot.entity) continue

      player.entity = null
      delete bot.players[player.username]
      delete bot.uuidToUsername[uuid]
      bot.emit('playerLeft', player)
    }
  })

  // unlink a passenger from its current vehicle (both directions)
  function unlinkPassenger (passenger) {
    const vehicle = passenger.vehicle
    if (vehicle && vehicle.passengers) {
      const index = vehicle.passengers.indexOf(passenger)
      if (index !== -1) vehicle.passengers.splice(index, 1)
    }
    passenger.vehicle = null
  }

  // link a passenger to a vehicle (both directions), moving it off any
  // previous vehicle first
  function linkPassenger (passenger, vehicle) {
    if (passenger.vehicle !== vehicle) unlinkPassenger(passenger)
    passenger.vehicle = vehicle
    if (vehicle && !vehicle.passengers.includes(passenger)) {
      vehicle.passengers.push(passenger)
    }
  }

  // attaching to a vehicle — only 1.8.x stacks (mounts) entities through
  // attach_entity (minecraft-data feature attachStackEntity); from 1.9 the
  // packet is leash-only and set_passengers (setPassengerStackEntity)
  // carries mount linkage, so building vehicle links from it there would
  // corrupt the model (leashed mobs would ride their holder).
  if (bot.supportFeature('attachStackEntity')) {
    bot._client.on('attach_entity', (packet) => {
      const passenger = fetchEntity(packet.entityId)
      const vehicle = packet.vehicleId === -1 ? null : fetchEntity(packet.vehicleId)

      linkPassenger(passenger, vehicle)

      if (bot.entity && packet.entityId === bot.entity.id) {
        const originalVehicle = bot.vehicle
        if (packet.vehicleId === -1) {
          bot.vehicle = null
          bot.emit('dismount', originalVehicle)
        } else {
          bot.vehicle = bot.entities[packet.vehicleId]
          bot.emit('mount')
        }
      }
    })
  }

  bot._client.on('set_passengers', ({ entityId, passengers }) => {
    const vehicle = entityId === -1 ? null : fetchEntity(entityId)
    const passengerEntities = passengers.map((passengerId) => fetchEntity(passengerId))

    // set_passengers carries the FULL passenger list for this vehicle:
    // anyone previously linked but absent from the new list has dismounted
    // and must be unlinked, or their position would track the vehicle forever.
    if (vehicle && vehicle.passengers) {
      for (const previous of vehicle.passengers.slice()) {
        if (!passengerEntities.includes(previous)) unlinkPassenger(previous)
      }
    }

    for (const passengerEntity of passengerEntities) {
      linkPassenger(passengerEntity, vehicle)
    }

    if (bot.entity) {
      if (passengers.includes(bot.entity.id)) {
        if (bot.vehicle !== vehicle) {
          bot.vehicle = vehicle
          bot.emit('mount')
        }
      } else if (bot.vehicle && bot.vehicle === vehicle) {
        // the bot was dropped from its vehicle's passenger list
        const originalVehicle = bot.vehicle
        bot.vehicle = null
        bot.emit('dismount', originalVehicle)
      }
    }
  })

  // dismounting when the vehicle (or a passenger) despawns.
  // NB: entityGone is emitted on bot, not bot._client — listening on the
  // client (as this once did) means the cleanup never ran and despawned
  // vehicles kept ghost passenger links.
  bot.on('entityGone', (entity) => {
    if (bot.vehicle === entity) {
      bot.vehicle = null
      bot.emit('dismount', (entity))
    }
    if (entity.passengers) {
      for (const passenger of entity.passengers.slice()) {
        unlinkPassenger(passenger)
      }
    }
    unlinkPassenger(entity)
  })

  bot.swingArm = swingArm
  bot.attack = attack
  bot.mount = mount
  bot.dismount = dismount
  bot.useOn = useOn
  bot.moveVehicle = moveVehicle

  function swingArm (arm = 'right', showHand = true) {
    if (bot.supportFeature('swingPacketIsPunch')) {
      // 26.3: the swing packet is the empty punch; the server swings the MAIN
      // hand with the held item's attack animation (ServerGamePacketListenerImpl
      // .handlePunch), so the arm argument cannot reach the wire.
      bot._client.write('punch', {})
      return
    }
    const hand = arm === 'right' ? 0 : 1
    const packet = {}
    if (showHand) packet.hand = hand
    bot._client.write('arm_animation', packet)
  }

  function useOn (target, clickPosition) {
    // TODO: check if not crouching will make make this action always use the item
    // Truthful-click (capability-fruit F2): the vanilla client right-click
    // sends INTERACT_AT (mouse 2, with the clicked point relative to the
    // entity) followed by INTERACT (mouse 0). Entities that resolve the
    // interaction in interactAt (armor stands equipping the held armor
    // piece being the canonical case) never see a bare INTERACT, which is
    // why the old single-packet path no-op'd on them with a success story.
    // clickPosition is the ABSOLUTE point being clicked (defaults stay
    // exactly at the old single-packet behavior when omitted).
    if (clickPosition) {
      useEntity(target, 2,
        clickPosition.x - target.position.x,
        clickPosition.y - target.position.y,
        clickPosition.z - target.position.z)
    }
    useEntity(target, 0)
  }

  function attack (target, swing = true) {
    // arm animation comes before the use_entity packet on 1.8
    if (bot.supportFeature('armAnimationBeforeUse')) {
      if (swing) {
        swingArm()
      }
      useEntity(target, 1)
    } else {
      useEntity(target, 1)
      if (swing) {
        swingArm()
      }
    }
  }

  function mount (target) {
    // TODO: check if crouching will make make this action always mount
    useEntity(target, 0)
  }

  function moveVehicle (left, forward) {
    if (bot.supportFeature('newPlayerInputPacket')) {
      // docs:
      // * left can take -1 or 1 : -1 means right, 1 means left
      // * forward can take -1 or 1 : -1 means backward, 1 means forward
      bot._client.write('player_input', {
        inputs: {
          forward: forward > 0,
          backward: forward < 0,
          left: left > 0,
          right: left < 0
        }
      })
    } else {
      // jump flag 0x00, not 0x01: the old constant "jump pressed" bit made
      // every steer packet a jump input. 0x02 (dismount) stays the dismount()
      // channel below. NB: measured on 1.21.1, steer_vehicle moves nothing
      // server-side for a packet client — vehicle travel must be authored via
      // bot.vehicleControl.authorVehicleMove (vehicle_control plugin).
      bot._client.write('steer_vehicle', {
        sideways: left,
        forward,
        jump: 0x00
      })
    }
  }

  function dismount () {
    if (bot.vehicle) {
      if (bot.supportFeature('newPlayerInputPacket')) {
        bot._client.write('player_input', {
          inputs: {
            jump: true
          }
        })
      } else {
        bot._client.write('steer_vehicle', {
          sideways: 0.0,
          forward: 0.0,
          jump: 0x02
        })
      }
    } else {
      bot.emit('error', new Error('dismount: not mounted'))
    }
  }

  function useEntity (target, leftClick, x, y, z) {
    const sneaking = bot.getControlState('sneak')
    if (leftClick && bot.supportFeature('attackUsesOwnPacket')) {
      // 26.1+: attacks travel on their own packet; use_entity only carries
      // interact / interact_at semantics there.
      bot._client.write('attack', {
        entityId: target.id
      })
      return
    }
    // x === 0 is a legal click coordinate — the old `x && y && z` guard
    // silently downgraded axis-aligned clicks to a plain interact.
    if (x !== undefined && y !== undefined && z !== undefined) {
      bot._client.write('use_entity', {
        target: target.id,
        mouse: leftClick,
        x,
        y,
        z,
        hand: 0, // interact_at carries a hand on modern protocols
        sneaking,
        location: new Vec3(x, y, z) // 26.1+ wire shape (lpVec3); extra field on older protocols
      })
    } else {
      bot._client.write('use_entity', {
        target: target.id,
        mouse: leftClick,
        hand: 0, // interact (mouse 0) carries a hand on modern protocols
        sneaking,
        location: new Vec3(0, 0, 0) // 26.1+ wire shape (lpVec3); extra field on older protocols
      })
    }
  }

  function fetchEntity (id) {
    return bot.entities[id] || (bot.entities[id] = new Entity(id))
  }
}

function parseMetadata (metadata, entityMetadata = {}) {
  if (metadata !== undefined) {
    for (const { key, value } of metadata) {
      entityMetadata[key] = value
    }
  }

  return entityMetadata
}

function extractSkinInformation (properties) {
  if (!properties) {
    return undefined
  }

  const props = Object.fromEntries(properties.map((e) => [e.name, e]))
  if (!props.textures || !props.textures.value) {
    return undefined
  }

  let skinTexture
  try { // Handles mojangson-style player data
    skinTexture = JSON.parse(Buffer.from(props.textures.value, 'base64'))
  } catch (e) {
    skinTexture = mojangson.simplify(mojangson.parse(Buffer.from(props.textures.value, 'base64').toString('utf-8')))
  }

  const skinTextureUrl = skinTexture?.textures?.SKIN?.url ?? undefined
  const skinTextureModel = skinTexture?.textures?.SKIN?.metadata?.model ?? undefined
  const capeTextureUrl = skinTexture?.textures?.CAPE?.url ?? undefined

  if (!skinTextureUrl) {
    return undefined
  }

  return { url: skinTextureUrl, model: skinTextureModel, capeUrl: capeTextureUrl }
}
