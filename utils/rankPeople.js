const { workplaceKey } = require('./workplaceKey');

// What the ranking needs to know about each person.
const RANK_FIELDS = 'gender governorate targetGovernorate profession workplace budget age preferences isVerified';

const HABITS = ['smoking', 'alcohol', 'cleanliness', 'partyHabits'];
const SITUATION_OF = { Etudiant: 'student', 'Employé': 'worker', Freelance: 'worker' };
const CLOSE_BUDGET = 100;
const CLOSE_AGE = 5;

// The best match is someone from the same governorate who has a house where
// the viewer is going; then someone from there going to the same place, to
// look for a house together. A viewer who has a house needs people without one.
const groupOf = (viewer, person) => {
    const sameOrigin = !!viewer.origin && person.origin === viewer.origin;
    const samePlace = !!viewer.place && person.place === viewer.place;

    if (viewer.house) {
        if (samePlace && !person.house) return sameOrigin ? 1 : 2;
        return sameOrigin && !person.house ? 3 : 4;
    }
    if (samePlace) {
        if (person.house) return sameOrigin ? 1 : 3;
        return sameOrigin ? 2 : 4;
    }
    return sameOrigin ? 5 : 6;
};

const describe = (user, house) => ({
    id: String(user._id),
    gender: user.gender,
    verified: !!user.isVerified,
    house: !!house,
    origin: user.governorate,
    place: house ? house.region : user.targetGovernorate,
    workplace: workplaceKey(user.workplace),
    situation: SITUATION_OF[user.profession],
    // The rent, for a house: what living there costs.
    budget: house ? house.price : user.budget,
    age: user.age,
    preferences: user.preferences ?? {}
});

const same = (a, b) => (a && a === b ? 1 : 0);
const close = (a, b, limit) => (a != null && b != null && Math.abs(a - b) <= limit ? 1 : 0);

// Compared one after the other, bigger first.
const scoresOf = (viewer, person) => [
    same(viewer.gender, person.gender), // the only ones the home page shows
    person.verified ? 1 : 0, // the others can't be contacted
    -groupOf(viewer, person),
    same(viewer.workplace, person.workplace),
    same(viewer.situation, person.situation),
    HABITS.filter((habit) => same(viewer.preferences[habit]?.[0], person.preferences[habit]?.[0])).length,
    close(viewer.budget, person.budget, CLOSE_BUDGET) + close(viewer.age, person.age, CLOSE_AGE)
];

/** The ids of `people`, best match for `viewer` first. `houses`: see houses.js. */
const rankPeople = (viewer, people, houses) => {
    const me = describe(viewer, houses.get(String(viewer._id)));
    return people
        .map((user) => {
            const person = describe(user, houses.get(String(user._id)));
            return { id: person.id, scores: scoresOf(me, person) };
        })
        .sort((a, b) => {
            const i = a.scores.findIndex((score, index) => score !== b.scores[index]);
            return i === -1 ? (a.id < b.id ? -1 : 1) : b.scores[i] - a.scores[i];
        })
        .map(({ id }) => id);
};

module.exports = { rankPeople, RANK_FIELDS };
