const { EventEmitter } = require('node:events')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const { createDeserializer } = require('minecraft-protocol/src/transforms/serializer')
const inject = require('../lib/plugins/entities')
const conv = require('../lib/conversions')

function testRelease (name, run) {
  for (const version of ['26.4', '26.4.1']) {
    test(version + ' ' + name, { timeout: 6000 }, () => run(version))
  }
}

function fixture (version) {
  const registry = require('prismarine-registry')(version)
  const bot = Object.assign(new EventEmitter(), { version, registry, supportFeature: registry.supportFeature, _client: new EventEmitter() })
  inject(bot)
  const Entity = require('prismarine-entity')(version)
  const entity = bot.entities[17] = new Entity(17)
  entity.position.set(10, 20, 30)
  entity.velocity.set(1, 2, 3)
  entity.yaw = conv.fromNotchianYaw(0)
  entity.pitch = 0
  return { bot, entity }
}

function near (actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `expected ${actual} to equal ${expected}`)
}

testRelease('teleport resolves position, degree angles and rotated velocity before announcing movement', version => {
  const { bot, entity } = fixture(version)
  const bytes = Buffer.from('8101114000000000000000400800000000000040100000000000003fe0000000000000bff0000000000000400000000000000042b4000042c80000000001b501', 'hex')
  const { data, metadata } = createDeserializer({ state: 'play', version }).parsePacketBuffer(bytes)
  assert.equal(metadata.size, bytes.length)
  assert.equal(data.name, 'entity_teleport')
  let moved = 0
  bot.on('entityMoved', current => {
    assert.equal(current, entity)
    assert.deepEqual(current.position, new Vec3(12, 3, 34))
    near(current.velocity.x, -1.5)
    near(current.velocity.y, -1)
    near(current.velocity.z, 3)
    near(conv.toNotchianYaw(current.yaw), 90)
    near(conv.toNotchianPitch(current.pitch), 90)
    assert.equal(current.onGround, true)
    moved++
  })
  bot._client.emit(data.name, data.params)
  assert.equal(moved, 1)
})

testRelease('relative rotation and vertical velocity use the previous entity state', version => {
  const { bot, entity } = fixture(version)
  entity.yaw = conv.fromNotchianYaw(75)
  entity.pitch = conv.fromNotchianPitch(-20)
  bot._client.emit('entity_teleport', {
    entityId: 17,
    x: 1,
    y: 2,
    z: 3,
    dx: 4,
    dy: 5,
    dz: 6,
    yaw: 15,
    pitch: 10,
    flags: { y: true, yaw: true, pitch: true, dy: true },
    onGround: false
  })
  assert.deepEqual(entity.position, new Vec3(1, 22, 3))
  assert.deepEqual(entity.velocity, new Vec3(4, 7, 6))
  near(conv.toNotchianYaw(entity.yaw), 90)
  near(conv.toNotchianPitch(entity.pitch), -10)
  assert.equal(entity.onGround, false)
})

test('26.3 teleport keeps its absolute position, byte angles and previous velocity', () => {
  const { bot, entity } = fixture('26.3')
  bot._client.emit('entity_teleport', { entityId: 17, x: 3, y: 4, z: 5, yaw: 64, pitch: 32, onGround: true })
  assert.deepEqual(entity.position, new Vec3(3, 4, 5))
  assert.deepEqual(entity.velocity, new Vec3(1, 2, 3))
  near(conv.toNotchianYaw(entity.yaw), 90)
  near(conv.toNotchianPitch(entity.pitch), 45)
})

testRelease('additive motion pushes only the addressed live entity once', version => {
  const { bot, entity } = fixture(version)
  const impulse = { x: -0.25, y: 0.5, z: 1 }
  bot._client.emit('add_entity_motion', { entityId: 18, velocity: impulse })
  assert.equal(bot.entities[18], undefined)
  assert.deepEqual(entity.velocity, new Vec3(1, 2, 3))
  bot._client.emit('add_entity_motion', { entityId: 17, velocity: impulse })
  assert.deepEqual(entity.velocity, new Vec3(0.75, 2.5, 4))
  bot._client.emit('explosion', { center: entity.position, blockCount: 0 })
  assert.deepEqual(entity.velocity, new Vec3(0.75, 2.5, 4))
})

for (const name of ['rel_entity_move', 'entity_move_look']) {
  testRelease(name + ' applies stepped and linear endpoints and the latest ground flag', version => {
    const { bot, entity } = fixture(version)
    for (const startImmediately of [false, true]) {
      entity.position.set(10, 20, 30)
      bot._client.emit(name, {
        entityId: 17,
        yaw: 64,
        pitch: 32,
        delta: {
          onGround: true,
          startImmediately,
          steps: [{ ticks: 1, dX: 4096, dY: 0, dZ: -4096 }, { ticks: 2, dX: -2048, dY: 8192, dZ: 0 }]
        }
      })
      assert.deepEqual(entity.position, new Vec3(10.5, 22, 29))
      assert.equal(entity.onGround, true)
      if (name === 'entity_move_look') {
        near(conv.toNotchianYaw(entity.yaw), 90)
        near(conv.toNotchianPitch(entity.pitch), 45)
      }
      bot._client.emit(name, { entityId: 17, yaw: 0, pitch: 0, delta: { onGround: false, dX: 0, dY: 2048, dZ: 0 } })
      assert.equal(entity.onGround, false)
      assert.deepEqual(entity.position, new Vec3(10.5, 22.5, 29))
    }
  })
}

testRelease('position sync carries independent head rotation and ground state at the endpoint', version => {
  const { bot, entity } = fixture(version)
  const end = new Vec3(10.5, -1, 31)
  for (const startImmediately of [false, true]) {
    entity.onGround = false
    bot._client.emit('sync_entity_position', {
      entityId: 17,
      yaw: 45,
      headYaw: 90,
      pitch: -20,
      onGround: true,
      position: { pathType: 'stepped', startImmediately, path: [{ position: entity.position }, { position: end }] }
    })
    assert.deepEqual(entity.position, end)
    assert.deepEqual(entity.velocity, new Vec3(1, 2, 3))
    near(conv.toNotchianYaw(entity.headYaw), 90)
    near(conv.toNotchianYaw(entity.yaw), 45)
    near(conv.toNotchianPitch(entity.pitch), -20)
    assert.equal(entity.onGround, true)
  }
})

testRelease('rotates velocity using the game sine table between cardinal angles', version => {
  const { bot, entity } = fixture(version)
  entity.velocity.set(0, 0, 1)
  bot._client.emit('entity_teleport', {
    entityId: 17, x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 0, yaw: 30, pitch: 0, flags: { yawDelta: true, dx: true, dz: true }, onGround: true
  })
  assert.equal(entity.velocity.x, -0.49997231364250183)
  assert.equal(entity.velocity.z, 0.866041362285614)
})

testRelease('relative steps round only changed coordinates, even when their sum is zero', version => {
  const { bot, entity } = fixture(version)
  entity.position.set(0.1, -0.1, 1.1)
  bot._client.emit('rel_entity_move', {
    entityId: 17,
    delta: {
      onGround: true,
      startImmediately: true,
      steps: [{ ticks: 1, dX: 1, dY: 0, dZ: 0 }, { ticks: 1, dX: -1, dY: 0, dZ: -2 }]
    }
  })
  assert.deepEqual(entity.position, new Vec3(410 / 4096, -0.1, 4504 / 4096))
})
