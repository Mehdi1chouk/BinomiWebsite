// The last 12 weeks (Monday to Sunday, in Tunis), the current one included.
const WEEKS = 12;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const TUNIS_OFFSET = 60 * 60 * 1000; // UTC+1 all year

const lastWeeks = () => {
  const monday = new Date(Date.now() + TUNIS_OFFSET);
  monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const start = new Date(monday.getTime() - TUNIS_OFFSET - (WEEKS - 1) * WEEK_MS);
  return Array.from({ length: WEEKS }, (_, i) => new Date(start.getTime() + i * WEEK_MS));
};

// How many per week. stages: the documents to count; date: when each happened.
const countPerWeek = async (Model, weeks, stages, date) => {
  const [start] = weeks;
  const rows = await Model.aggregate([
    ...stages,
    { $project: { date } },
    { $match: { date: { $gte: start } } },
    { $group: { _id: { $floor: { $divide: [{ $subtract: ['$date', start] }, WEEK_MS] } }, count: { $sum: 1 } } },
  ]);
  const counts = new Array(WEEKS).fill(0);
  for (const { _id, count } of rows) if (_id < WEEKS) counts[_id] = count;
  return counts;
};

module.exports = { lastWeeks, countPerWeek };
