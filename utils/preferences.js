// The accepted answers and how many can be chosen, per category. Same list as
// the site's (binomy_frontend: src/app/shared/data/preference-categories.ts):
// change both together.
const PREFERENCES = {
    interests: { max: 3, options: ['movies', 'sport', 'fashion', 'gaming', 'arts', 'music', 'travel', 'cooking'] },
    personality: { max: 3, options: ['creative', 'extroverted', 'introverted', 'calm', 'communicative', 'friendly'] },
    partyHabits: { max: 1, options: ['party-lover', 'homebody', 'occasional'] },
    smoking: { max: 1, options: ['smoker', 'non-smoker', 'occasional-smoker'] },
    alcohol: { max: 1, options: ['drinker', 'non-drinker', 'occasional-drinker'] },
    cleanliness: { max: 1, options: ['tidy', 'relaxed', 'perfectionist'] },
};

const INVALID_PREFERENCES_MESSAGE = 'Préférences invalides. Rechargez la page et réessayez.';

// Preferences arrive as a JSON string (multipart form field). Returns them
// with every category filled in, or null if anything in them isn't accepted.
const parsePreferences = (json) => {
    let sent;
    try {
        sent = JSON.parse(json);
    } catch (error) {
        return null;
    }
    if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return null;
    if (Object.keys(sent).some((id) => !Object.hasOwn(PREFERENCES, id))) return null;

    const preferences = {};
    for (const [id, { max, options }] of Object.entries(PREFERENCES)) {
        const chosen = sent[id] ?? [];
        if (!Array.isArray(chosen) || chosen.length > max) return null;
        if (new Set(chosen).size !== chosen.length) return null;
        if (!chosen.every((option) => options.includes(option))) return null;
        preferences[id] = chosen;
    }
    return preferences;
};

module.exports = { parsePreferences, INVALID_PREFERENCES_MESSAGE };
