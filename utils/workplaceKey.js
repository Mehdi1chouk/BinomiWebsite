// "I.S.G  Sousse" and "isg sousse" are the same place. Same rule as the
// frontend's shared/common-points.ts.
const workplaceKey = (value) => String(value ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\./g, '').replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim();

module.exports = { workplaceKey };
