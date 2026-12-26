// The roommates an owner looks for, themselves not counted. The house archives
// itself once that many have joined.
const MAX_PLACES = 20;

/**
 * What is wrong with this number of places, or null. When editing, `room` is
 * the house as it is now: those who already joined keep their place.
 */
const placesProblem = (value, room) => {
    const places = Number(value);
    // An older house keeps a number that is over the limit.
    const tooMany = places > MAX_PLACES && places !== room?.nombreDeColocation;
    if (!Number.isInteger(places) || places < 1 || tooMany) {
        return `Le nombre de colocataires doit être un nombre entier entre 1 et ${MAX_PLACES}`;
    }
    const joined = room?.occupants.length ?? 0;
    if (places < joined) {
        return `${joined} colocataires ont déjà rejoint ce logement : choisissez au moins ${joined}`;
    }
    return null;
};

module.exports = { placesProblem };
