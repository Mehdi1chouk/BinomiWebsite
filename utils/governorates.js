// Same names as the frontend's public/data/allLocations.json: change together.
const GOVERNORATES = [
    'Ariana', 'Beja', 'Ben Arous', 'Bizerte', 'Gabes', 'Gafsa', 'Jendouba', 'Kairouan',
    'Kasserine', 'Kebili', 'Kef', 'Mahdia', 'Mannouba', 'Medenine', 'Monastir', 'Nabeul',
    'Sfax', 'Sidi Bouzid', 'Siliana', 'Sousse', 'Tataouine', 'Tozeur', 'Tunis', 'Zaghouan'
];

const isGovernorate = (value) => GOVERNORATES.includes(value);

module.exports = { isGovernorate };
