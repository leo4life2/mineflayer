const { Vec3 } = require('vec3')

module.exports = loader

function loader (registry) {
  class Particle {
    constructor (id, position, offset, count = 1, movementSpeed = 0, longDistanceRender = false) {
      this.id = id
      Object.assign(this, registry.particles[id] || registry.particlesByName[id])
      this.position = position
      this.offset = offset
      this.count = count
      this.movementSpeed = movementSpeed
      this.longDistanceRender = longDistanceRender
    }

    static fromNetwork (packet) {
      if (registry.supportFeature('particlesPacketHasPerAxisVelocity')) {
        // 26.3: three velocity offsets and a randomization type. The classic
        // ServerLevel.sendParticles(..., speed) writes the same speed on all
        // three axes; movementSpeed is that shared value, or null when the
        // axes differ (then read velocityOffset).
        const sameSpeed = packet.velocityOffsetX === packet.velocityOffsetY && packet.velocityOffsetY === packet.velocityOffsetZ
        const particle = new Particle(
          packet.particle.type,
          new Vec3(packet.x, packet.y, packet.z),
          new Vec3(packet.offsetX, packet.offsetY, packet.offsetZ),
          packet.amount,
          sameSpeed ? packet.velocityOffsetX : null,
          packet.longDistance
        )
        particle.velocityOffset = new Vec3(packet.velocityOffsetX, packet.velocityOffsetY, packet.velocityOffsetZ)
        particle.randomization = packet.randomization
        return particle
      }
      if (registry.supportFeature('updatedParticlesPacket')) {
        // TODO: We add extra data that's inside packet.particle.data that varies by the particle's .type
        return new Particle(
          packet.particle.type,
          new Vec3(packet.x, packet.y, packet.z),
          new Vec3(packet.offsetX, packet.offsetY, packet.offsetZ),
          packet.amount,
          packet.velocityOffset,
          packet.longDistance
        )
      } else {
        return new Particle(
          packet.particleId,
          new Vec3(packet.x, packet.y, packet.z),
          new Vec3(packet.offsetX, packet.offsetY, packet.offsetZ),
          packet.particles,
          packet.particleData,
          packet.longDistance
        )
      }
    }
  }

  return Particle
}
