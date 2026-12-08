const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const { createDeserializer, createSerializer } = require('minecraft-protocol')
const inject = require('../lib/plugins/entities')

function sample (version, name) {
  const registry = require('prismarine-registry')(version)
  const bot = Object.assign(new EventEmitter(), { version, registry, supportFeature: registry.supportFeature, _client: new EventEmitter() })
  inject(bot)

  const integer = version === '1.21.1'
  const velocity = integer ? { x: -1000, y: 3200, z: 6000 } : { x: -0.125, y: 0.4, z: 0.75 }
  const packet = { name, params: { entityId: 17, velocity } }
  if (name === 'spawn_entity') {
    Object.assign(packet.params, {
      type: registry.entitiesByName.item.id,
      objectUUID: '00000000-0000-4000-8000-000000000000',
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      headPitch: 0,
      objectData: 1
    })
  }
  const codec = { version, state: 'play' }
  const bytes = createSerializer({ ...codec, isServer: true }).createPacketBuffer(packet)
  const { data, metadata } = createDeserializer(codec).parsePacketBuffer(bytes)
  assert.equal(metadata.size, bytes.length)
  bot._client.emit(data.name, data.params)
  const { x, y, z } = bot.entities[17].velocity
  return { frame: bytes.toString('hex'), decoded: data.params.velocity, bot: { x, y, z } }
}

if (require.main === module) {
  for (const name of ['spawn_entity', 'entity_velocity']) {
    test(name + ' converts the 1.21.1 integer velocity once', () => {
      const result = sample('1.21.1', name)
      assert.deepEqual(result.decoded, { x: -1000, y: 3200, z: 6000 })
      assert.deepEqual(result.bot, { x: -0.125, y: 0.4, z: 0.75 })
    })
    test(name + ' preserves the 26.4 decoded velocity', () => {
      const result = sample('26.4', name)
      assert.ok(Math.abs(result.decoded.y - 0.4) < 0.0001)
      assert.deepEqual(result.bot, result.decoded)
    })
  }
}

module.exports = sample
