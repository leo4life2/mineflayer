// The serverbound block_dig (ServerboundPlayerActionPacket) status ids, i.e.
// the ordinals of ServerboundPlayerActionPacket.Action. 26.3 inserted
// CHANGE_DESTROY_DIRECTION at 1, so every id after START_DESTROY_BLOCK moved up
// by one (a stale number is a silent failure class: a "cancel" becomes a
// direction change and a "finish" becomes an abort).
module.exports = (registry) => registry.supportFeature('playerActionHasChangeDestroyDirection')
  ? {
      START_DESTROY_BLOCK: 0,
      CHANGE_DESTROY_DIRECTION: 1,
      ABORT_DESTROY_BLOCK: 2,
      STOP_DESTROY_BLOCK: 3,
      DROP_ALL_ITEMS: 4,
      DROP_ITEM: 5,
      RELEASE_USE_ITEM: 6,
      SWAP_ITEM_WITH_OFFHAND: 7,
      STAB: 8
    }
  : {
      START_DESTROY_BLOCK: 0,
      ABORT_DESTROY_BLOCK: 1,
      STOP_DESTROY_BLOCK: 2,
      DROP_ALL_ITEMS: 3,
      DROP_ITEM: 4,
      RELEASE_USE_ITEM: 5,
      SWAP_ITEM_WITH_OFFHAND: 6,
      STAB: 7
    }
