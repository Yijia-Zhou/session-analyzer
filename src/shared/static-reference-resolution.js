'use strict';

function staticReferenceResolution(ref, target, events, offset = 0) {
  return {
    targetVerified: true,
    target,
    evidenceRef: ref,
    context: {
      events: events.map(({ id }, index) => ({
        eventId: id,
        timelineIndex: offset + index,
        anchor: id === target.eventId,
      })),
    },
  };
}

module.exports = { staticReferenceResolution };
