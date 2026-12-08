const { EventEmitter, once } = require('node:events')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const botLibrary = require('..')
const data = require('minecraft-data')

test('the last tested version has official protocol 778', () => {
  assert.equal(botLibrary.testedVersions.at(-1), '26.4')
  assert.equal(botLibrary.latestSupportedVersion, '26.4')
  assert.equal(data.versionsByMinecraftVersion.pc[botLibrary.latestSupportedVersion].version, 778)
})

for (const [version, expected] of [['26.3', 777], ['26.4', 778]]) {
  test('createBot reaches plugin injection on ' + version + ' without a socket', async () => {
    const client = Object.assign(new EventEmitter(), { version })
    const bot = botLibrary.createBot({ username: 'Maple', version, client, loadInternalPlugins: false })
    assert.equal(bot.version, version)
    assert.equal(bot.protocolVersion, expected)
    assert.equal(bot.registry.version.version, expected)
    await once(bot, 'inject_allowed')
  })
}

test('one offline bot loads its normal plugins with the transport held closed', async () => {
  let transports = 0
  const bot = botLibrary.createBot({
    host: '127.0.0.1', port: 25700, username: 'Maple', version: '26.4', auth: 'offline',
    connect () { transports++ }
  })
  try {
    await once(bot, 'inject_allowed')
    assert.equal(transports, 1)
    for (const name of ['blockAt', 'setControlState', 'chat']) assert.equal(typeof bot[name], 'function')
    assert.equal(bot._client.version, '26.4')
    const Column = require('prismarine-chunk')(bot.registry)
    const column = new Column({ minY: 0, worldHeight: 16 })
    bot.world = { getColumn: (x, z) => x === 4 && z === -3 ? column : null }
    bot._client.emit('chunk_biomes', { biomes: [
      { position: { x: -3, z: 4 }, data: Buffer.from([0, 1]) },
      { position: { x: 4, z: -3 }, data: Buffer.from([0, 6]) }
    ] })
    assert.equal(column.getBiome({ x: 2, y: 1, z: 3 }), 6)
  } finally {
    bot._client.emit('end', 'fixture complete')
  }
})

test('the ceiling still refuses a missing data entry', () => {
  const table = data.versionsByMinecraftVersion.pc
  const entry = table['26.4']
  const filename = require.resolve('../lib/loader')
  const cached = require.cache[filename]
  try {
    delete table['26.4']
    delete require.cache[filename]
    assert.throws(() => require('../lib/loader'), /Version '26.4' not supported by minecraft-data/)
  } finally {
    table['26.4'] = entry
    require.cache[filename] = cached
  }
})

test('a newer registry with a different protocol still fails the server gate', () => {
  const registryModule = require.cache[require.resolve('prismarine-registry')]
  const original = registryModule.exports
  try {
    registryModule.exports = name => name === 'future-fixture'
      ? { version: { version: 779, '>': () => true } } : original(name)
    const client = Object.assign(new EventEmitter(), { version: 'future-fixture' })
    assert.throws(() => botLibrary.createBot({ username: 'Maple', client, loadInternalPlugins: false }), /Latest supported version is '26.4'/)
  } finally {
    registryModule.exports = original
  }
})
