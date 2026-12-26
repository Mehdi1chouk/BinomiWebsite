// Small pages, so the lists stay fast however many there are. A page past the
// end (its last item was just deleted) gives the last one.
const PAGE_SIZE = 20;
const pageOf = (asked, total) => Math.min(Math.max(parseInt(asked, 10) || 1, 1), Math.max(Math.ceil(total / PAGE_SIZE), 1));

const searchRegex = (query) => {
  const text = typeof query === 'string' ? query.trim() : '';
  return text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
};

module.exports = { PAGE_SIZE, pageOf, searchRegex };
