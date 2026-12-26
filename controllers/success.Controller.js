const HistoryModel = require('../models/History.model');
const RoomModel = require('../models/Room.model');
const UserModel = require('../models/User.model');
const { lastWeeks, countPerWeek } = require('../utils/weeks');
const { PAGE_SIZE, pageOf, searchRegex } = require('../utils/adminLists');

const NOT_ADMIN = { role: { $ne: 'admin' } };
// People who found someone: in a colocation of the site, or an owner who said
// "yes, on Binomy" when archiving.
const HOUSED = { $or: [{ type: 'colocation' }, { type: 'archive', found: 'binomy' }] };
// A house counts once, however many times it was filled.
const FILLED_HOUSES = [
  { $match: { $or: [{ type: 'complete' }, { type: 'archive', found: 'binomy' }] } },
  { $sort: { date: 1 } },
  {
    $group: {
      _id: '$room',
      date: { $first: '$date' },
      dateUnknown: { $first: '$dateUnknown' },
      full: { $max: { $eq: ['$type', 'complete'] } },
    },
  },
];
const KNOWN_DATE = { $match: { dateUnknown: { $ne: true } } };

const failed = (res, message, error) =>
  res.status(500).json({ success: false, message, error: process.env.NODE_ENV === 'production' ? undefined : error.message });

// Whole days between someone's sign-up and their first colocation.
const averageDays = async () => {
  const [row] = await HistoryModel.aggregate([
    { $match: { type: 'colocation', dateUnknown: { $ne: true } } },
    { $unwind: '$people' },
    { $group: { _id: '$people', first: { $min: '$date' } } },
    { $lookup: { from: UserModel.collection.name, localField: '_id', foreignField: '_id', pipeline: [{ $project: { createdAt: 1 } }], as: 'user' } },
    { $unwind: '$user' },
    { $project: { ms: { $subtract: ['$first', '$user.createdAt'] } } },
    { $match: { ms: { $gte: 0 } } },
    { $group: { _id: null, ms: { $avg: '$ms' } } },
  ]);
  return row ? Math.round(row.ms / (24 * 60 * 60 * 1000)) : null;
};

exports.getSuccess = async (req, res) => {
  try {
    const weeks = lastWeeks();
    const [contacts, colocations, houses, inContact, housed, days, signedUp, verified, weeklyContacts, weeklyColocations, weeklyHouses] =
      await Promise.all([
        HistoryModel.countDocuments({ type: 'contact' }),
        HistoryModel.countDocuments({ type: 'colocation' }),
        HistoryModel.aggregate([...FILLED_HOUSES, { $group: { _id: '$full', count: { $sum: 1 } } }]),
        HistoryModel.distinct('people', { type: 'contact' }),
        HistoryModel.distinct('people', HOUSED),
        averageDays(),
        UserModel.countDocuments(NOT_ADMIN),
        UserModel.countDocuments({ ...NOT_ADMIN, isVerified: true }),
        countPerWeek(HistoryModel, weeks, [{ $match: { type: 'contact' } }], '$date'),
        countPerWeek(HistoryModel, weeks, [{ $match: { type: 'colocation' } }, KNOWN_DATE], '$date'),
        countPerWeek(HistoryModel, weeks, [...FILLED_HOUSES, KNOWN_DATE], '$date'),
      ]);

    // The steps are about the accounts that exist today, the totals about everyone.
    const [contactAccounts, housedAccounts] = await Promise.all(
      [inContact, housed].map((ids) => UserModel.countDocuments({ ...NOT_ADMIN, _id: { $in: ids } })),
    );
    const count = (full) => houses.find((row) => row._id === full)?.count ?? 0;

    res.status(200).json({
      success: true,
      data: {
        contacts,
        colocations,
        fullHouses: count(true),
        declaredHouses: count(false),
        people: housed.length,
        averageDays: days,
        steps: { signedUp, verified, inContact: contactAccounts, housed: housedAccounts },
        weekly: { weeks, contacts: weeklyContacts, colocations: weeklyColocations, houses: weeklyHouses },
      },
    });
  } catch (error) {
    failed(res, 'Error fetching success numbers', error);
  }
};

// The names today: null for a deleted account.
const peopleById = async (ids) => {
  const users = await UserModel.find({ _id: { $in: ids } }).select('firstname lastname').lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return (id) => byId.get(String(id)) ?? null;
};

// Who lives, or lived, with whom: a page of houses, the latest first.
exports.getHouseholds = async (req, res) => {
  try {
    const match = [{ $match: HOUSED }];
    const regex = searchRegex(req.query.query);
    if (regex) {
      const users = await UserModel.find({
        $or: [
          { firstname: regex },
          { lastname: regex },
          { email: regex },
          { $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ['$firstname', ''] }, ' ', { $ifNull: ['$lastname', ''] }] }, regex } } },
        ],
      }).select('_id').lean();
      match.push({
        $match: { $or: [{ people: { $in: users.map((user) => user._id) } }, { 'house.ville': regex }, { 'house.region': regex }] },
      });
    }

    // An old colocation whose house is not known stands alone.
    const households = [...match, { $group: { _id: { $ifNull: ['$room', '$_id'] }, last: { $max: '$date' } } }];
    const [counted] = await HistoryModel.aggregate([...households, { $count: 'total' }]);
    const total = counted?.total ?? 0;
    const page = pageOf(req.query.page, total);
    const shown = await HistoryModel.aggregate([
      ...households,
      { $sort: { last: -1, _id: -1 } },
      { $skip: (page - 1) * PAGE_SIZE },
      { $limit: PAGE_SIZE },
    ]);

    const ids = shown.map((row) => row._id);
    const [entries, rooms, fulls] = await Promise.all([
      HistoryModel.find({ $and: [HOUSED, { $or: [{ room: { $in: ids } }, { _id: { $in: ids } }] }] }).sort({ date: 1 }).lean(),
      RoomModel.find({ _id: { $in: ids } }).select('type region ville nombreDeColocation user_id').lean(),
      HistoryModel.find({ type: 'complete', room: { $in: ids }, dateUnknown: { $ne: true } }).sort({ date: 1 }).lean(),
    ]);
    const personOf = await peopleById(entries.flatMap((entry) => entry.people));
    const roomById = new Map(rooms.map((room) => [String(room._id), room]));

    const data = ids.map((id) => {
      const mine = entries.filter((entry) => String(entry.room ?? entry._id) === String(id));
      const last = mine[mine.length - 1];
      const room = roomById.get(String(id));
      const binomes = mine
        .filter((entry) => entry.type === 'colocation')
        .map((entry) => ({
          person: personOf(entry.people.find((person) => String(person) !== String(entry.owner))),
          since: entry.dateUnknown ? null : entry.date,
          endedAt: entry.endedAt ?? null,
        }));
      const places = room?.nombreDeColocation ?? last.house?.places ?? null;
      const living = binomes.filter((binome) => !binome.endedAt).length;
      return {
        _id: id,
        kind: room?.type ?? last.house?.kind ?? null,
        ville: room?.ville ?? last.house?.ville ?? null,
        region: room?.region ?? last.house?.region ?? null,
        places,
        living,
        listing: !room ? 'gone' : room.user_id ? 'active' : 'archived',
        declared: mine.some((entry) => entry.type === 'archive'),
        fullSince: fulls.find((entry) => String(entry.room) === String(id))?.date ?? null,
        owner: personOf(last.owner),
        binomes,
      };
    });

    res.status(200).json({ success: true, data, total, page, pageSize: PAGE_SIZE });
  } catch (error) {
    failed(res, 'Error fetching households', error);
  }
};

const RECENT_CONTACTS = 20;

// For someone's page: who they are in contact with (never what they write) and
// who they live or lived with.
exports.relationsOf = async (userId) => {
  const mine = { type: 'colocation', people: userId };
  const [contactCount, contacts, colocations] = await Promise.all([
    HistoryModel.countDocuments({ type: 'contact', people: userId }),
    HistoryModel.find({ type: 'contact', people: userId }).sort({ date: -1 }).limit(RECENT_CONTACTS).lean(),
    HistoryModel.find(mine).sort({ date: -1 }).lean(),
  ]);
  // The other binômes of the house they live in now.
  const current = colocations.filter((entry) => !entry.endedAt);
  const others = await HistoryModel.find({
    type: 'colocation', room: { $in: current.map((entry) => entry.room) }, endedAt: null, people: { $ne: userId },
  }).lean();

  const personOf = await peopleById([...contacts, ...colocations, ...others].flatMap((entry) => entry.people));
  const otherThan = (entry, id) => entry.people.find((person) => String(person) !== String(id));
  const row = (person, entry) => ({
    person: personOf(person),
    date: entry.dateUnknown ? null : entry.date,
    endedAt: entry.endedAt ?? null,
    ville: entry.house?.ville ?? null,
  });
  return {
    contactCount,
    contacts: contacts.map((entry) => row(otherThan(entry, userId), entry)),
    roommates: [
      ...current.map((entry) => row(otherThan(entry, userId), entry)),
      ...others.map((entry) => row(otherThan(entry, entry.owner), entry)),
    ],
    pastRoommates: colocations.filter((entry) => entry.endedAt).map((entry) => row(otherThan(entry, userId), entry)),
  };
};
